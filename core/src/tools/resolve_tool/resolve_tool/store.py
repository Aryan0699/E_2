from typing import Protocol

from resolve_tool.models import PlaceholderRecord, ResolutionCandidate, StoredResolution


class ResolveStore(Protocol):
    """Database boundary required by ResolveTool."""

    def lookup_placeholders(
        self, *, user_id: str, session_id: str, source,
        placeholder_names: set[str],
    ) -> dict[str, PlaceholderRecord]: ...

    def persist_resolutions(
        self, candidates: list[ResolutionCandidate],
    ) -> dict[str, StoredResolution]: ...

    def lookup_resolved(
        self, *, user_id: str, session_id: str, source, resolved_names: set[str],
    ) -> dict[str, StoredResolution]: ...

    def close(self) -> None: ...

