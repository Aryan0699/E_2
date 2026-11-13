"""Prepare replacements in RAM; commit only after a successful Stage-4 verdict."""
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import secrets
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category, Verdict
from input_guardrails.core.exceptions import GuardrailError, LimitExceeded
from input_guardrails.core.interfaces import EntityDetector, EntitySpan, Vault
from input_guardrails.core.types import Canonicalized, Mapping, MappingIdentity, PendingMappings, Request, SecretResult
from input_guardrails.security.span_utils import resolve_spans

PREFIX = {Category.ENS: 'ENS', Category.ADDRESS: 'ADDR', Category.PERSON: 'PERSON',
          Category.EMAIL: 'EMAIL', Category.PHONE: 'PHONE', Category.IDENTITY: 'IDENTITY',
          Category.CARD: 'CARD', Category.TXHASH: 'TXHASH'}

@dataclass(repr=False)
class PreparedEntities:
    sanitized_text: str | None
    sanitized_decoded: tuple[str, ...]
    mappings: PendingMappings = field(repr=False)
    flags: frozenset[str] = frozenset()
    committed: bool = False

    @property
    def placeholders(self) -> list[dict[str, str]]:
        return [{'placeholder': m.placeholder, 'category': m.identity.category.value,
                 'tag': m.identity.tag.value} for m in self.mappings.entries.values()]

    def discard(self) -> None:
        self.mappings.clear()
        self.sanitized_text = None
        self.sanitized_decoded = ()


class EntityDetectionStage:
    def __init__(self, settings: Settings, detector: EntityDetector, vault: Vault):
        self.settings, self.detector, self.vault = settings, detector, vault

    def run(self, request: Request, canonical: Canonicalized, secret_result: SecretResult) -> PreparedEntities:
        if secret_result.stop or secret_result.detected:
            raise GuardrailError('SECRET_STAGE_BLOCKED')
        pending = PendingMappings()
        now = datetime.now(timezone.utc)
        total = 0
        def detect(text):
            nonlocal total
            matches = self.detector.detect(text, user_id=request.user_id)
            total += len(matches)
            if total > self.settings.max_entity_matches:
                raise LimitExceeded('ENTITY_MATCH_LIMIT')
            return resolve_spans(matches, text, self.settings.max_entity_matches)
        def placeholder(span: EntitySpan) -> str:
            identity = MappingIdentity(request.user_id, request.tag, span.category, span.normalized_value)
            if identity in pending.entries:
                return pending.entries[identity].placeholder
            mapping = self.vault.lookup(identity, now)
            if mapping is None:
                origin = 'USER' if request.tag.value == 'USER' else 'EXT'
                # Random 128-bit decimal IDs avoid durable counter reservations for blocked requests.
                token = f'<{PREFIX[span.category]}_{origin}_{secrets.randbits(128)}>'
                mapping = Mapping(identity, token, now, now + timedelta(days=self.settings.entity_ttl_days[span.category]))
            return pending.add(mapping).placeholder
        def replace(text, replacements):
            for start, end, value in sorted(replacements, reverse=True):
                text = text[:start] + value + text[end:]
            return text
        try:
            clean_spans = detect(canonical.clean_text)
            decoded = []
            source_regions = []
            for segment in canonical.decoded_segments:
                spans = detect(segment.text)
                decoded.append(replace(segment.text, [(s.start, s.end, placeholder(s)) for s in spans]))
                if spans:
                    if segment.depth > 1:
                        # Only original-source links exist today; intermediate views
                        # cannot be safely rewritten around a nested protected entity.
                        raise GuardrailError('NESTED_ENTITY_SOURCE_UNSAFE')
                    a, b = segment.source_start, segment.source_end
                    if not 0 <= a < b <= len(canonical.clean_text):
                        raise GuardrailError('ENCODED_ENTITY_SOURCE_UNSAFE')
                    source_regions.append((a, b))
            # Union nested/overlapping source regions, then suppress overlapping clean spans.
            merged = []
            for a, b in sorted(source_regions):
                if merged and a <= merged[-1][1]:
                    merged[-1] = (merged[-1][0], max(b, merged[-1][1]))
                else:
                    merged.append((a, b))
            # Extend source redactions to cover any intersecting protected span,
            # so a partially overlapping entity cannot leak a readable fragment.
            for span in clean_spans:
                if any(span.start < b and a < span.end for a, b in merged):
                    source_regions.append((span.start, span.end))
            if source_regions:
                merged = []
                for a, b in sorted(source_regions):
                    if merged and a <= merged[-1][1]:
                        merged[-1] = (merged[-1][0], max(b, merged[-1][1]))
                    else:
                        merged.append((a, b))
            replacements = [(a, b, '<REDACTED_ENCODED>') for a, b in merged]
            for span in clean_spans:
                if any(span.start < b and a < span.end for a, b in merged):
                    # Whole encoded region is deliberately neutralized; do not allocate dead mappings.
                    continue
                replacements.append((span.start, span.end, placeholder(span)))
            sanitized = replace(canonical.clean_text, replacements)
            flags = canonical.flags | ({'encoded_entity_redacted'} if merged else set())
            return PreparedEntities(sanitized, tuple(decoded), pending, frozenset(flags))
        except GuardrailError:
            pending.clear()
            raise
        except Exception:
            pending.clear()
            raise GuardrailError('ENTITY_STAGE_FAILED') from None

    def commit_after_verdict(self, prepared: PreparedEntities, verdict: Verdict) -> None:
        """Future orchestrator passes the actual Stage-4 verdict, never a scan result.

        A conflict or expiration fails closed; retry all stages with fresh mappings.
        The returned sanitized text is never rewritten after classifier inference.
        """
        try:
            verdict = Verdict(verdict)
        except (ValueError, TypeError):
            prepared.discard()
            raise GuardrailError('INVALID_VERDICT') from None
        if verdict == Verdict.BLOCK:
            prepared.discard()
            return
        if prepared.sanitized_text is None or prepared.committed:
            raise GuardrailError('PREPARED_RESULT_UNAVAILABLE')
        try:
            canonical = self.vault.commit(list(prepared.mappings.entries.values()), datetime.now(timezone.utc))
            if (set(canonical) != set(prepared.mappings.entries)
                or any(canonical[k].placeholder != v.placeholder for k, v in prepared.mappings.entries.items())):
                raise GuardrailError('VAULT_CONTRACT_VIOLATION')
            prepared.committed = True
        except GuardrailError:
            prepared.discard()
            raise
        except Exception:
            prepared.discard()
            raise GuardrailError('ENTITY_COMMIT_FAILED') from None
