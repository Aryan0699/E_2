from dataclasses import dataclass
from datetime import datetime
import re
from input_guardrails.core.enums import Category, Source
from input_guardrails.core.exceptions import GuardrailError

@dataclass(frozen=True, repr=False)
class Request:
    prompt_id: str
    session_id: str
    prompt: str
    source: Source
    user_id: str
    wallet_address: str | None = None

    @classmethod
    def validate(cls, prompt_id, session_id, prompt, source, user_id, wallet_address=None):
        identifiers = (prompt_id, session_id, user_id)
        if (not isinstance(prompt, str) or any(
            not isinstance(value, str) or not value.strip() for value in identifiers
        )):
            raise GuardrailError("INVALID_ARGUMENT")
        try:
            origin = Source(source)
        except (ValueError, TypeError):
            raise GuardrailError("INVALID_SOURCE") from None
        if wallet_address is not None and (not isinstance(wallet_address, str)
                                           or re.fullmatch(r'0x[0-9a-fA-F]{40}', wallet_address) is None):
            raise GuardrailError('INVALID_ARGUMENT')
        return cls(prompt_id, session_id, prompt, origin, user_id, wallet_address.lower() if wallet_address else None)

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

@dataclass(frozen=True, repr=False)
class ContactMatch:
    start: int
    end: int
    name: str

@dataclass(frozen=True)
class SecretResult:
    detected: bool = False
    category: str | None = None
    reason_code: str = "NO_SECRET_DETECTED"
    stop: bool = False
    flags: frozenset[str] = frozenset()
    seed_word_count: int = 0
    # True when a USER prompt must be confirmed by the user before it continues.
    seed_review: bool = False
    clean_contacts: tuple[ContactMatch, ...] = ()
    decoded_contacts: tuple[tuple[ContactMatch, ...], ...] = ()
    # Offsets into canonical.clean_text. Stage 3 still checks entity privacy before preserving these.
    url_spans: tuple[tuple[int, int], ...] = ()

@dataclass(frozen=True, repr=False)
class MappingIdentity:
    user_id: str
    session_id: str
    prompt_id: str
    source: Source
    category: Category
    normalized_value: str
    wallet_address: str | None = None

@dataclass(frozen=True, repr=False)
class Mapping:
    identity: MappingIdentity
    placeholder_name: str
    placeholder_value: str
    created_at: datetime

    @property
    def origin_prompt_id(self) -> str:
        return self.identity.prompt_id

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
