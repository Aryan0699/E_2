from typing import Protocol
from input_guardrails.core.types import Mapping, MappingIdentity

class InjectionClassifier(Protocol):
    def load(self) -> None: ...
    def predict(self, text: str) -> float: ...
    def predict_many(self, texts: tuple[str, ...]) -> float: ...
    def close(self) -> None: ...

class EntityDetector(Protocol):
    def detect(self, text: str, *, user_id: str) -> list["EntitySpan"]: ...

class Vault(Protocol):
    def resolve(self, identities: list[MappingIdentity], *,
                display_values: dict[MappingIdentity, str] | None = None) -> dict[MappingIdentity, Mapping]:
        """Atomically reuse within a prompt or allocate from session counters.

        ``display_values`` (exact text the user typed) is stored alongside a new mapping but
        is never part of the identity.
        """
        ...
    def close(self) -> None: ...

class KeyStore(Protocol):
    def get_or_create_key(self, *, allow_create: bool = True) -> bytes: ...

from dataclasses import dataclass
from input_guardrails.core.enums import Category

@dataclass(frozen=True, repr=False)
class EntitySpan:
    start: int
    end: int
    category: Category
    normalized_value: str
    # Exact prompt substring text[start:end]; never part of a mapping identity.
    original_text: str = ''

class AuditLogger(Protocol):
    def record(self, event: "AuditEvent") -> bool: ...
    def close(self) -> None: ...

from input_guardrails.core.types import AuditEvent
