from dataclasses import dataclass, field
from datetime import datetime
from input_guardrails.core.enums import Category, Tag
from input_guardrails.core.exceptions import GuardrailError

@dataclass(frozen=True, repr=False)
class Request:
    prompt: str
    user_id: str
    tag: Tag

    @classmethod
    def validate(cls, prompt, user_id, tag):
        if not isinstance(prompt, str) or not isinstance(user_id, str) or not user_id.strip():
            raise GuardrailError("INVALID_ARGUMENT")
        try:
            origin = Tag(tag)
        except (ValueError, TypeError):
            raise GuardrailError("INVALID_TAG") from None
        return cls(prompt, user_id, origin)

@dataclass(frozen=True, repr=False)
class DecodedSegment:
    text: str
    source_start: int
    source_end: int
    encoding: str
    depth: int

@dataclass(frozen=True, repr=False)
class Canonicalized:
    clean_text: str
    scan_text: str
    decoded_segments: tuple[DecodedSegment, ...]
    flags: frozenset[str]

@dataclass(frozen=True)
class SecretResult:
    detected: bool = False
    category: str | None = None
    reason_code: str = "NO_SECRET_DETECTED"
    stop: bool = False
    flags: frozenset[str] = frozenset()

@dataclass(frozen=True, repr=False)
class MappingIdentity:
    user_id: str
    tag: Tag
    category: Category
    normalized_value: str

@dataclass(frozen=True, repr=False)
class Mapping:
    identity: MappingIdentity
    placeholder: str
    created_at: datetime
    expires_at: datetime

    def valid_at(self, now: datetime) -> bool:
        if now.tzinfo is None or self.expires_at.tzinfo is None:
            raise ValueError("UTC_TIMESTAMP_REQUIRED")
        return now < self.expires_at

@dataclass(repr=False)
class PendingMappings:
    """Per-request identity cache. Vault lookup must precede allocation.

    Stage 3 must reuse these entries for every repeated occurrence. Later vault
    commits reconcile conflicts before returning text; blocked requests discard it.
    """
    entries: dict[MappingIdentity, Mapping] = field(default_factory=dict)

    def add(self, mapping: Mapping) -> Mapping:
        return self.entries.setdefault(mapping.identity, mapping)

    def clear(self) -> None:
        self.entries.clear()

@dataclass(frozen=True)
class AuditEvent:
    trace_id: str
    user_ref: str
    tag: str
    stage_reached: str
    verdict: str
    reason_code: str
    blocking_stage: str | None
    injection_score: float | None
    risk: str
    flags: tuple[str, ...]
    entity_counts: dict[str, int]
    placeholder_count: int
    duration_ms: float
    model_identifier: str
    model_version: str | None
