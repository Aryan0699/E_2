"""Stage 3: prepare masked views; commit mappings after Stage 4."""
from dataclasses import dataclass, field
from collections import Counter

from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import GuardrailError, LimitExceeded
from input_guardrails.core.interfaces import EntityDetector, EntitySpan, Vault
from input_guardrails.core.types import Canonicalized, ContactMatch, DecodedSegment, Mapping, MappingIdentity, Request, SecretResult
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


@dataclass(repr=False)
class EntityPlan:
    canonical: Canonicalized
    clean_spans: list[EntitySpan]
    decoded_spans: list[tuple[DecodedSegment, list[EntitySpan]]]
    source_regions: list[tuple[int, int]]
    identities: list[MappingIdentity]
    classifier_views: tuple[str, ...]
    # First exact text seen per identity; sent to the vault for storage only.
    display_values: dict[MappingIdentity, str] = field(default_factory=dict)

    @property
    def entity_counts(self) -> dict[str, int]:
        return dict(Counter(item.category.value for item in self.identities))


def replace_spans(text: str, replacements: list[tuple[int, int, str]]) -> str:
    for start, end, value in sorted(replacements, reverse=True):
        text = text[:start] + value + text[end:]
    return text


class EntityReplacementStage:
    def __init__(self, settings: Settings, detector: EntityDetector, vault: Vault):
        self.settings, self.detector, self.vault = settings, detector, vault

    def prepare(self, request: Request, canonical: Canonicalized,
                secret: SecretResult | None = None) -> EntityPlan:
        total = 0
        urls = secret.url_spans if secret else ()
        public_in_url = {Category.PUBLIC_ADDRESS, Category.TRANSACTION_HASH, Category.NUMBER}

        def overlaps(start: int, end: int, regions: tuple[tuple[int, int], ...]) -> bool:
            return any(start < right and left < end for left, right in regions)

        def detect(text: str, contacts: tuple[ContactMatch, ...],
                   protected: tuple[tuple[int, int], ...] = ()) -> list[EntitySpan]:
            nonlocal total
            matches = self.detector.detect(text, user_id=request.user_id)
            trusted = [EntitySpan(match.start, match.end, Category.CONTACT_NAME, match.name)
                       for match in contacts]
            # Cover an overlapping PERSON span as one contact, so no part of a
            # saved contact's full name remains visible to the classifier.
            for person in [span for span in matches if span.category == Category.PERSON_NAME]:
                hits = [item for item in trusted if person.start < item.end and item.start < person.end]
                if hits:
                    start = min([person.start] + [item.start for item in hits])
                    end = max([person.end] + [item.end for item in hits])
                    trusted = [item for item in trusted if item not in hits]
                    trusted.append(EntitySpan(start, end, Category.CONTACT_NAME, hits[0].normalized_value))
            matches = [span for span in matches if span.category != Category.PERSON_NAME
                       or not any(span.start < item.end and item.start < span.end for item in trusted)]
            if protected:
                for span in [*trusted, *matches]:
                    if overlaps(span.start, span.end, protected) and span.category not in public_in_url:
                        raise GuardrailError('URL_PRIVACY_VIOLATION')
                trusted = [span for span in trusted if not overlaps(span.start, span.end, protected)]
                matches = [span for span in matches if not overlaps(span.start, span.end, protected)]
            total += len(matches) + len(trusted)
            if total > self.settings.max_entity_matches:
                raise LimitExceeded('ENTITY_MATCH_LIMIT')
            return resolve_spans([*trusted, *matches], text, self.settings.max_entity_matches)

        def identity(span: EntitySpan) -> MappingIdentity:
            return MappingIdentity(
                request.user_id,
                request.session_id,
                request.prompt_id,
                request.source,
                span.category,
                span.normalized_value,
                request.wallet_address,
            )

        try:
            clean_spans = detect(canonical.scan_text, secret.clean_contacts if secret else (), urls)
            decoded_spans: list[tuple[DecodedSegment, list[EntitySpan]]] = []
            source_regions: list[tuple[int, int]] = []
            ordered_identities: list[MappingIdentity] = []
            seen: set[MappingIdentity] = set()
            display_values: dict[MappingIdentity, str] = {}

            def remember(span: EntitySpan) -> None:
                item = identity(span)
                if item not in seen:
                    seen.add(item)
                    ordered_identities.append(item)
                if span.original_text and item not in display_values:
                    display_values[item] = span.original_text

            for segment_index, segment in enumerate(canonical.decoded_segments):
                contacts = secret.decoded_contacts[segment_index] if secret else ()
                inside_url = overlaps(segment.source_start, segment.source_end, urls)
                if inside_url and not any(left <= segment.source_start and segment.source_end <= right
                                          for left, right in urls):
                    raise GuardrailError('URL_SPAN_UNSAFE')
                protected = ((0, len(segment.text)),) if inside_url else ()
                spans = detect(segment.text, contacts, protected)
                decoded_spans.append((segment, spans))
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

            def in_encoded_region(span: EntitySpan) -> bool:
                return any(span.start < end and start < span.end for start, end in merged)

            # Contacts receive the first counters, but only for values that will
            # survive source-region redaction in the visible output.
            for span in clean_spans:
                if span.category == Category.CONTACT_NAME and not in_encoded_region(span):
                    remember(span)
            for _, spans in decoded_spans:
                for span in spans:
                    if span.category == Category.CONTACT_NAME:
                        remember(span)
            for span in clean_spans:
                if not in_encoded_region(span):
                    remember(span)
            for _, spans in decoded_spans:
                for span in spans:
                    remember(span)

            # These category markers are classification-only. No vault lookup or
            # counter allocation occurs until Stage 4 accepts the masked views.
            replacements = [(start, end, '<REDACTED_ENCODED>') for start, end in merged]
            for span in clean_spans:
                if in_encoded_region(span):
                    continue
                replacements.append((span.start, span.end, f'<{span.category.value.upper()}>'))
            classifier_visible = replace_spans(canonical.clean_text, replacements)
            classifier_decoded = []
            for segment, spans in decoded_spans:
                classifier_decoded.append(replace_spans(
                    segment.text,
                    [(span.start, span.end, f'<{span.category.value.upper()}>') for span in spans],
                ))
            return EntityPlan(canonical, clean_spans, decoded_spans, merged,
                              ordered_identities, (classifier_visible, *classifier_decoded),
                              display_values)
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('ENTITY_STAGE_FAILED') from None

    def commit(self, plan: EntityPlan) -> PreparedEntities:
        try:
            resolved = self.vault.resolve(plan.identities, display_values=plan.display_values)
            if set(resolved) != set(plan.identities):
                raise GuardrailError('VAULT_CONTRACT_VIOLATION')

            replacements = [(start, end, '<REDACTED_ENCODED>') for start, end in plan.source_regions]
            for span in plan.clean_spans:
                if any(span.start < end and start < span.end for start, end in plan.source_regions):
                    continue
                identity = next(item for item in plan.identities
                                if item.category == span.category and item.normalized_value == span.normalized_value)
                replacements.append((span.start, span.end, resolved[identity].placeholder_name))
            sanitized = replace_spans(plan.canonical.clean_text, replacements)

            sanitized_decoded = []
            for segment, spans in plan.decoded_spans:
                decoded_replacements = []
                for span in spans:
                    identity = next(item for item in plan.identities
                                    if item.category == span.category and item.normalized_value == span.normalized_value)
                    decoded_replacements.append((span.start, span.end, resolved[identity].placeholder_name))
                sanitized_decoded.append(replace_spans(segment.text, decoded_replacements))
            flags = plan.canonical.flags | ({'encoded_entity_redacted'} if plan.source_regions else set())
            mappings = tuple(resolved[item] for item in plan.identities)
            return PreparedEntities(sanitized, tuple(sanitized_decoded), mappings, frozenset(flags))
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('ENTITY_STAGE_FAILED') from None

    def run(self, request: Request, canonical: Canonicalized) -> PreparedEntities:
        """Standalone entity entry point; the pipeline uses prepare/commit."""
        return self.commit(self.prepare(request, canonical))
