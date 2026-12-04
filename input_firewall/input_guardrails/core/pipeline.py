"""Canonicalize, scan secrets, prepare entities, classify, then commit mappings."""
from dataclasses import replace
import hashlib
import hmac
import logging
import re
import secrets
from threading import RLock
from time import monotonic
from uuid import uuid4

from input_guardrails.config.settings import Settings
from input_guardrails.config.thresholds import THRESHOLDS
from input_guardrails.core.enums import Source, Verdict
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.interfaces import AuditLogger, EntityDetector, InjectionClassifier, Vault
from input_guardrails.core.types import AuditEvent, Request
from input_guardrails.output.response_builder import ResponseBuilder
from input_guardrails.stages.stage1_canonicalization import CanonicalizationStage
from input_guardrails.stages.stage2_secret_detection import SecretDetectionStage
from input_guardrails.stages.stage3_entity_replacement import EntityPlan, EntityReplacementStage, PreparedEntities
from input_guardrails.stages.stage4_injection_detection import InjectionDetectionStage


logger = logging.getLogger('input_guardrails.pipeline')


class GuardrailPipeline:
    def __init__(self, settings: Settings, *, classifier: InjectionClassifier,
                 entity_detector: EntityDetector, vault: Vault, audit: AuditLogger):
        self.settings, self.classifier, self.vault, self.audit = settings, classifier, vault, audit
        self.stage1 = CanonicalizationStage(settings)
        self.stage2 = SecretDetectionStage(settings)
        self.stage3 = EntityReplacementStage(settings, entity_detector, vault)
        self.stage4 = InjectionDetectionStage(classifier)
        self._responses = ResponseBuilder()
        self._gate = RLock()
        self._closed = False
        self._audit_key = secrets.token_bytes(32)

    def process(self, prompt_id, session_id, prompt, source, user_id, wallet_address=None,
                seed_review_approved=False, contact_names=(), injection_only=False):
        request = Request.validate(prompt_id, session_id, prompt, source, user_id, wallet_address)
        if not isinstance(contact_names, (list, tuple)) or any(
            not isinstance(name, str) or not name.strip() for name in contact_names
        ):
            raise GuardrailError('INVALID_CONTACT_NAMES')
        for value, limit, code in (
            (request.user_id, self.settings.max_user_id_bytes, 'USER_ID_BYTE_LIMIT'),
            (request.session_id, self.settings.max_session_id_bytes, 'SESSION_ID_BYTE_LIMIT'),
            (request.prompt_id, self.settings.max_prompt_id_bytes, 'PROMPT_ID_BYTE_LIMIT'),
        ):
            try:
                if len(value.encode('utf-8')) > limit:
                    return self._finish(
                        request, uuid4().hex, monotonic(), 'API', Verdict.BLOCK,
                        code, set(), None, None,
                    )
            except UnicodeError:
                raise GuardrailError('INVALID_IDENTIFIER') from None
        if not self._gate.acquire(blocking=False):
            return self._finish(
                request, uuid4().hex, monotonic(), 'API', Verdict.BLOCK,
                'PIPELINE_BUSY', set(), None, None,
            )
        try:
            return self._process(request, seed_review_approved=seed_review_approved,
                                 contact_names=tuple(contact_names), injection_only=injection_only)
        finally:
            self._gate.release()

    def _process(self, request: Request, *, seed_review_approved=False, contact_names=(), injection_only=False):
        trace_id, started = uuid4().hex, monotonic()
        stage, flags, prepared, plan, score = 'API', set(), None, None, None
        verdict, reason = Verdict.BLOCK, 'PIPELINE_CLOSED'
        seed_word_count = 0

        def check_deadline() -> None:
            if monotonic() - started > self.settings.request_timeout_seconds:
                raise GuardrailError('REQUEST_TIMEOUT')

        try:
            if self._closed:
                raise GuardrailError('PIPELINE_CLOSED')
            stage = 'STAGE_1'
            canonical = self.stage1.run(request.prompt)
            flags.update(canonical.flags)
            check_deadline()

            if injection_only:
                flags.add('injection_only')
            else:
                stage = 'STAGE_2'
                secret = self.stage2.run(request, canonical, seed_review_approved=seed_review_approved,
                                         contact_names=contact_names)
                seed_word_count = secret.seed_word_count
                flags.update(secret.flags)
                if secret.stop or secret.detected:
                    raise GuardrailError(secret.reason_code)
                if secret.seed_review and not seed_review_approved:
                    raise GuardrailError('SEED_WORD_REVIEW_REQUIRED')
                check_deadline()

                stage = 'STAGE_3_ENTITY_PREPARATION'
                plan = self.stage3.prepare(request, canonical, secret)
                check_deadline()

            stage = 'STAGE_4_PROMPT_INJECTION'
            injection = self.stage4.run(canonical, request.source, views=plan.classifier_views if plan is not None else None)
            score, verdict = injection.score, injection.verdict
            if verdict == Verdict.BLOCK:
                raise GuardrailError('INJECTION_BLOCK')
            check_deadline()

            # Full scans commit mappings only after acceptance; injection-only scans never touch the vault.
            if injection_only:
                # No entity detector or vault access: preserve the user's exact values after classification.
                prepared = PreparedEntities(request.prompt, (), ())
            else:
                stage = 'VAULT_COMMIT'
                prepared = self.stage3.commit(plan)
            flags.update(prepared.flags)
            check_deadline()
            reason = 'INJECTION_REVIEW' if verdict == Verdict.SUSPICIOUS else (
                'INJECTION_CHECK_COMPLETE' if injection_only else 'SCAN_COMPLETE')
        except GuardrailError as exc:
            verdict = Verdict.BLOCK
            reason = exc.code if re.fullmatch(r'[A-Z0-9_]{1,64}', exc.code) else 'SECURITY_OPERATION_FAILED'
        except Exception:
            verdict, reason = Verdict.BLOCK, 'PIPELINE_FAILED'
        return self._finish(
            request, trace_id, started, stage, verdict, reason, flags, prepared, score, plan=plan,
            seed_word_count=seed_word_count,
        )

    def _reference(self, value: str) -> str:
        return hmac.new(self._audit_key, value.encode('utf-8'), hashlib.sha256).hexdigest()

    def _finish(self, request, trace_id, started, stage, verdict, reason, flags, prepared, score,
                *, plan: EntityPlan | None = None, seed_word_count: int = 0):
        response = self._responses.build(
            request, trace_id, verdict, flags, reason_code=reason,
            blocking_stage=stage, score=score, prepared=prepared,
            seed_word_count=seed_word_count,
        )
        metadata = prepared.placeholders if prepared is not None else ()
        counts = plan.entity_counts if plan is not None else {}
        logger.log(logging.WARNING if verdict == Verdict.BLOCK else logging.INFO,
                   'firewall decision', extra={'fields': {
                       'trace_id': trace_id, 'source': request.source.value,
                       'stage_reached': stage, 'verdict': verdict.value,
                       'reason_code': reason, 'injection_score': score,
                       'seed_word_count': seed_word_count,
                       'suspicious_threshold': THRESHOLDS[request.source][0],
                       'block_threshold': THRESHOLDS[request.source][1],
                       'entity_tags': sorted(counts), 'entity_counts': counts,
                       'placeholder_count': len(metadata),
                       'placeholder_types': sorted({item['tag'] for item in metadata}),
                       'vault_committed': prepared is not None and 'injection_only' not in flags,
                       'duration_ms': round((monotonic() - started) * 1000, 3),
                   }})
        event = AuditEvent(
            trace_id=trace_id,
            user_ref=self._reference(request.user_id),
            session_ref=self._reference(request.session_id),
            prompt_ref=self._reference(request.prompt_id),
            source=request.source.value,
            stage_reached=stage,
            verdict=verdict.value,
            reason_code=reason,
            blocking_stage=response.blocking_stage,
            injection_score=score,
            risk=response.risk,
            flags=response.flags,
            entity_counts=counts,
            placeholder_count=len(metadata),
            duration_ms=round((monotonic() - started) * 1000, 3),
            model_identifier=self.settings.model_repository,
            model_version=getattr(self.classifier, 'version', None),
        )
        try:
            logged = self.audit.record(event)
        except Exception:
            logged = False
        if not logged:
            response = replace(
                response,
                flags=tuple(sorted(set(response.flags) | {'audit_unavailable'})),
            )
        if prepared is not None:
            prepared.discard()
        return response

    def clear_user_context(self, user_id, session_id=None):
        with self._gate:
            self.stage2.clear_user_context(user_id, session_id)

    def close(self):
        with self._gate:
            if self._closed:
                return
            self._closed = True
            self.stage2.close()
            try:
                self.classifier.close()
            finally:
                try:
                    self.vault.close()
                finally:
                    self.audit.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()
