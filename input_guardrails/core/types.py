from dataclasses import dataclass
from datetime import datetime
from input_guardrails.core.enums import Category, Source
from input_guardrails.core.exceptions import GuardrailError

@dataclass(frozen=True, repr=False)
class Request:
    prompt_id: str
    session_id: str
    prompt: str
    source: Source
    user_id: str

    @classmethod
    def validate(cls, prompt_id, session_id, prompt, source, user_id):
        identifiers = (prompt_id, session_id, user_id)
        if (not isinstance(prompt, str) or any(
            not isinstance(value, str) or not value.strip() for value in identifiers
        )):
            raise GuardrailError("INVALID_ARGUMENT")
        try:
            origin = Source(source)
        except (ValueError, TypeError):
            raise GuardrailError("INVALID_SOURCE") from None
        return cls(prompt_id, session_id, prompt, origin, user_id)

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
    session_id: str
    prompt_id: str
    source: Source
    category: Category
    normalized_value: str

@dataclass(frozen=True, repr=False)
class Mapping:
    identity: MappingIdentity
    placeholder_name: str
    placeholder_value: str
    created_at: datetime

    @property
    def category(self) -> Category:
        """Resolver-store compatibility without importing the resolver package."""
        return self.identity.category

    @property
    def origin_prompt_id(self) -> str:
        return self.identity.prompt_id

@dataclass(frozen=True, repr=False)
class ResolutionIdentity:
    user_id: str
    session_id: str
    source: Source
    source_placeholder: str
    source_category: Category
    resolved_value: str
    resolver: str

@dataclass(frozen=True, repr=False)
class StoredResolution:
    identity: ResolutionIdentity
    resolved_placeholder: str
    created_at: datetime

    @property
    def candidate(self) -> ResolutionIdentity:
        """Resolver-store compatibility alias."""
        return self.identity

@dataclass(frozen=True)
class AuditEvent:
    trace_id: str
    user_ref: str
    session_ref: str
    prompt_ref: str
    source: str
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
