from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import GuardrailError, LimitExceeded
from input_guardrails.core.interfaces import EntitySpan

# Specific validated identifiers take priority over PERSON NER and numeric matches.
PRIORITY = {category: i for i, category in enumerate((
    Category.ETHEREUM_NAME, Category.EMAIL_ID, Category.PUBLIC_ADDRESS,
    Category.UNCLASSIFIED_VALUE,
    Category.TRANSACTION_HASH, Category.PHONE_NUMBER, Category.CONTACT_NAME,
    Category.PERSON_NAME,
    Category.NUMBER))}

def resolve_spans(spans: list[EntitySpan], text: str, limit: int) -> list[EntitySpan]:
    if len(spans) > limit:
        raise LimitExceeded('ENTITY_MATCH_LIMIT')
    chosen = []
    for span in sorted(spans, key=lambda s: (PRIORITY[s.category], -(s.end-s.start), s.start)):
        if not 0 <= span.start < span.end <= len(text) or not span.normalized_value:
            raise GuardrailError('INVALID_ENTITY_SPAN')
        if not any(span.start < old.end and old.start < span.end for old in chosen):
            chosen.append(span)
    return sorted(chosen, key=lambda s: s.start)
