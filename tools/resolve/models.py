from dataclasses import asdict, dataclass

from input_guardrails.core.enums import Source
from input_guardrails.core.exceptions import GuardrailError


@dataclass(frozen=True, repr=False)
class ResolveContext:
    """Authenticated host context; never accept these fields from LLM arguments."""

    user_id: str
    session_id: str
    prompt_id: str
    source: Source

    @classmethod
    def validate(cls, user_id, session_id, prompt_id, source):
        if any(not isinstance(value, str) or not value.strip()
               for value in (user_id, session_id, prompt_id)):
            raise GuardrailError('INVALID_RESOLVE_CONTEXT')
        try:
            origin = Source(source)
        except (TypeError, ValueError):
            raise GuardrailError('INVALID_SOURCE') from None
        return cls(user_id, session_id, prompt_id, origin)


@dataclass(frozen=True, repr=False)
class ResolveResponse:
    request_id: str
    prompt_id: str
    status: str
    resolved_prompt: str | None
    resolutions: tuple[dict[str, str], ...] = ()
    unresolved: tuple[dict[str, str], ...] = ()
    warnings: tuple[str, ...] = ()
    error_code: str | None = None
    log_written: bool = False

    def to_dict(self) -> dict:
        value = asdict(self)
        value['resolutions'] = list(self.resolutions)
        value['unresolved'] = list(self.unresolved)
        value['warnings'] = list(self.warnings)
        return value
