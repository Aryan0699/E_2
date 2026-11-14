from dataclasses import asdict, dataclass
from datetime import datetime

from resolve_tool.enums import Category, Source
from resolve_tool.errors import ResolveError


@dataclass(frozen=True, repr=False)
class ResolveContext:
    """Trusted application context. Do not construct it from LLM arguments."""

    user_id: str
    session_id: str
    source: Source

    @classmethod
    def validate(cls, user_id, session_id, source):
        if any(not isinstance(value, str) or not value.strip()
               for value in (user_id, session_id)):
            raise ResolveError("INVALID_RESOLVE_CONTEXT")
        try:
            parsed_source = Source(source)
        except (TypeError, ValueError):
            raise ResolveError("INVALID_SOURCE") from None
        return cls(user_id, session_id, parsed_source)


@dataclass(frozen=True, repr=False)
class PlaceholderRecord:
    user_id: str
    session_id: str
    source: Source
    placeholder_name: str
    placeholder_value: str
    category: Category
    created_at: datetime


@dataclass(frozen=True, repr=False)
class ResolutionCandidate:
    user_id: str
    session_id: str
    source: Source
    source_placeholder: str
    source_category: Category
    resolved_value: str
    resolver: str


@dataclass(frozen=True, repr=False)
class StoredResolution:
    candidate: ResolutionCandidate
    resolved_placeholder: str
    resolved_index: int
    resolved_at: datetime


@dataclass(frozen=True, repr=False)
class ResolveResponse:
    request_id: str
    status: str
    resolved_prompt: str | None
    resolutions: tuple[dict[str, str], ...] = ()
    unresolved: tuple[dict[str, str], ...] = ()
    warnings: tuple[str, ...] = ()
    error_code: str | None = None

    def to_dict(self) -> dict:
        result = asdict(self)
        result["resolutions"] = list(self.resolutions)
        result["unresolved"] = list(self.unresolved)
        result["warnings"] = list(self.warnings)
        return result

