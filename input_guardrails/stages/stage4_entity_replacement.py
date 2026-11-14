"""Detect entities, allocate session-scoped placeholders, and persist atomically."""
from dataclasses import dataclass

from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import GuardrailError, LimitExceeded
from input_guardrails.core.interfaces import EntityDetector, EntitySpan, Vault
from input_guardrails.core.types import Canonicalized, DecodedSegment, Mapping, MappingIdentity, Request
from input_guardrails.security.span_utils import resolve_spans


@dataclass(repr=False)
class PreparedEntities:
    sanitized_text: str | None
    sanitized_decoded: tuple[str, ...]
    mappings: tuple[Mapping, ...]
    flags: frozenset[str] = frozenset()
    committed: bool = True

    @property
    def placeholders(self) -> list[dict[str, str]]:
        return [
            {'placeholder': mapping.placeholder_name, 'tag': mapping.identity.category.value}
            for mapping in self.mappings
        ]

    def discard(self) -> None:
        self.sanitized_text = None
        self.sanitized_decoded = ()
        self.mappings = ()


class EntityReplacementStage:
    def __init__(self, settings: Settings, detector: EntityDetector, vault: Vault):
        self.settings, self.detector, self.vault = settings, detector, vault

    def run(self, request: Request, canonical: Canonicalized) -> PreparedEntities:
        total = 0

        def detect(text: str) -> list[EntitySpan]:
            nonlocal total
            matches = self.detector.detect(text, user_id=request.user_id)
            total += len(matches)
            if total > self.settings.max_entity_matches:
                raise LimitExceeded('ENTITY_MATCH_LIMIT')
            return resolve_spans(matches, text, self.settings.max_entity_matches)

        def identity(span: EntitySpan) -> MappingIdentity:
            return MappingIdentity(
                request.user_id,
                request.session_id,
                request.prompt_id,
                request.source,
                span.category,
                span.normalized_value,
            )

        def replace(text: str, replacements: list[tuple[int, int, str]]) -> str:
            for start, end, value in sorted(replacements, reverse=True):
                text = text[:start] + value + text[end:]
            return text

        try:
            clean_spans = detect(canonical.clean_text)
            decoded_spans: list[tuple[DecodedSegment, list[EntitySpan]]] = []
            source_regions: list[tuple[int, int]] = []
            ordered_identities: list[MappingIdentity] = []
            seen: set[MappingIdentity] = set()

            def remember(span: EntitySpan) -> None:
                item = identity(span)
                if item not in seen:
                    seen.add(item)
                    ordered_identities.append(item)

            for span in clean_spans:
                remember(span)
            for segment in canonical.decoded_segments:
                spans = detect(segment.text)
                decoded_spans.append((segment, spans))
                for span in spans:
                    remember(span)
                if spans:
                    if segment.depth > 1:
                        raise GuardrailError('NESTED_ENTITY_SOURCE_UNSAFE')
                    start, end = segment.source_start, segment.source_end
                    if not 0 <= start < end <= len(canonical.clean_text):
                        raise GuardrailError('ENCODED_ENTITY_SOURCE_UNSAFE')
                    source_regions.append((start, end))

            merged: list[tuple[int, int]] = []
            for start, end in sorted(source_regions):
                if merged and start <= merged[-1][1]:
                    merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
                else:
                    merged.append((start, end))
            for span in clean_spans:
                if any(span.start < end and start < span.end for start, end in merged):
                    source_regions.append((span.start, span.end))
            if source_regions:
                merged = []
                for start, end in sorted(source_regions):
                    if merged and start <= merged[-1][1]:
                        merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
                    else:
                        merged.append((start, end))

            resolved = self.vault.resolve(ordered_identities)
            if set(resolved) != set(ordered_identities):
                raise GuardrailError('VAULT_CONTRACT_VIOLATION')

            replacements = [(start, end, '<REDACTED_ENCODED>') for start, end in merged]
            for span in clean_spans:
                if any(span.start < end and start < span.end for start, end in merged):
                    continue
                replacements.append((span.start, span.end, resolved[identity(span)].placeholder_name))
            sanitized = replace(canonical.clean_text, replacements)

            sanitized_decoded = []
            for segment, spans in decoded_spans:
                sanitized_decoded.append(replace(
                    segment.text,
                    [(span.start, span.end, resolved[identity(span)].placeholder_name) for span in spans],
                ))
            flags = canonical.flags | ({'encoded_entity_redacted'} if merged else set())
            mappings = tuple(resolved[item] for item in ordered_identities)
            return PreparedEntities(sanitized, tuple(sanitized_decoded), mappings, frozenset(flags))
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('ENTITY_STAGE_FAILED') from None
