"""Exactly four stages. No input ingestion and no main LLM or tool execution."""
from collections import Counter
from dataclasses import replace
import hashlib
import hmac
import re
import secrets
from threading import RLock
from time import monotonic
from uuid import uuid4
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Verdict
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.interfaces import AuditLogger, EntityDetector, InjectionClassifier, Vault
from input_guardrails.core.types import AuditEvent, Request
from input_guardrails.output.response_builder import ResponseBuilder
from input_guardrails.stages.stage1_canonicalization import CanonicalizationStage
from input_guardrails.stages.stage2_secret_detection import SecretDetectionStage
from input_guardrails.stages.stage3_entity_detection import EntityDetectionStage
from input_guardrails.stages.stage4_injection_detection import InjectionDetectionStage

class GuardrailPipeline:
    def __init__(self, settings: Settings, *, classifier: InjectionClassifier,
                 entity_detector: EntityDetector, vault: Vault, audit: AuditLogger):
        self.settings, self.classifier, self.vault, self.audit = settings, classifier, vault, audit
        self.stage1 = CanonicalizationStage(settings)
        self.stage2 = SecretDetectionStage(settings)
        self.stage3 = EntityDetectionStage(settings, entity_detector, vault)
        self.stage4 = InjectionDetectionStage(classifier)
        self._responses = ResponseBuilder()
        self._gate = RLock()
        self._closed = False
        self._audit_key = secrets.token_bytes(32)

    def process(self, prompt, user_id, tag):
        request = Request.validate(prompt, user_id, tag)
        try:
            if len(request.user_id.encode('utf-8')) > self.settings.max_user_id_bytes:
                return self._finish(request, uuid4().hex, monotonic(), 'API', Verdict.BLOCK,
                                    'USER_ID_BYTE_LIMIT', set(), None, None)
        except UnicodeError:
            raise GuardrailError('INVALID_USER_ID') from None
        # Single active request per instance: bounded model concurrency without a queue.
        if not self._gate.acquire(blocking=False):
            return self._finish(request, uuid4().hex, monotonic(), 'API', Verdict.BLOCK,
                                'PIPELINE_BUSY', set(), None, None)
        try:
            return self._process(request)
        finally:
            self._gate.release()

    def _process(self, request):
        trace_id, started = uuid4().hex, monotonic()
        stage, flags, prepared, score = 'API', set(), None, None
        verdict, reason = Verdict.BLOCK, 'PIPELINE_CLOSED'
        def check_deadline():
            if monotonic() - started > self.settings.request_timeout_seconds:
                raise GuardrailError('REQUEST_TIMEOUT')
        try:
            if self._closed:
                raise GuardrailError('PIPELINE_CLOSED')
            stage = 'STAGE_1'
            canonical = self.stage1.run(request.prompt)
            flags.update(canonical.flags)
            check_deadline()
            stage = 'STAGE_2'
            secret = self.stage2.run(request, canonical)
            flags.update(secret.flags)
            if secret.stop or secret.detected:
                raise GuardrailError(secret.reason_code)
            check_deadline()
            stage = 'STAGE_3'
            prepared = self.stage3.run(request, canonical, secret)
            flags.update(prepared.flags)
            check_deadline()
            stage = 'STAGE_4'
            injection = self.stage4.run(prepared, request.tag)
            score, verdict = injection.score, injection.verdict
            check_deadline()
            reason = 'INJECTION_BLOCK' if verdict == Verdict.BLOCK else 'INJECTION_REVIEW' if verdict == Verdict.SUSPICIOUS else 'SCAN_COMPLETE'
            if verdict != Verdict.BLOCK:
                stage = 'COMMIT'
                # Conflicts block; no automatic retries that would duplicate USER history.
                self.stage3.commit_after_verdict(prepared, verdict)
                stage = 'STAGE_4'
        except GuardrailError as exc:
            verdict = Verdict.BLOCK
            reason = exc.code if re.fullmatch(r'[A-Z0-9_]{1,64}', exc.code) else 'SECURITY_OPERATION_FAILED'
        except Exception:
            # Boundary only: native/dependency details never enter the response or logs.
            verdict, reason = Verdict.BLOCK, 'PIPELINE_FAILED'
        return self._finish(request, trace_id, started, stage, verdict, reason, flags, prepared, score)

    def _finish(self, request, trace_id, started, stage, verdict, reason, flags, prepared, score):
        response = self._responses.build(request, trace_id, verdict, flags, reason_code=reason,
                                         blocking_stage=stage, score=score, prepared=prepared)
        metadata = prepared.placeholders if prepared is not None else ()
        counts = Counter(x['category'] for x in metadata)
        event = AuditEvent(
            trace_id=trace_id, user_ref=hmac.new(self._audit_key, request.user_id.encode('utf-8'), hashlib.sha256).hexdigest(),
            tag=request.tag.value, stage_reached=stage, verdict=verdict.value,
            reason_code=reason, blocking_stage=response.blocking_stage,
            injection_score=score, risk=response.risk, flags=response.flags,
            entity_counts=dict(counts), placeholder_count=len(metadata),
            duration_ms=round((monotonic()-started)*1000, 3),
            model_identifier=self.settings.model_repository,
            model_version=getattr(self.classifier, 'version', None),
        )
        try:
            logged = self.audit.record(event)
        except Exception:
            logged = False
        if not logged:
            # Audit failure is visible, but never changes the security verdict.
            response = replace(response, flags=tuple(sorted(set(response.flags) | {'audit_unavailable'})))
        if prepared is not None:
            prepared.discard()
        return response

    def clear_user_context(self, user_id):
        with self._gate:
            self.stage2.clear_user_context(user_id)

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
