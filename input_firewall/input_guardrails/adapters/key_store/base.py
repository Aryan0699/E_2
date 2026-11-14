from typing import Protocol

class KeyStore(Protocol):
    def get_or_create_key(self, *, allow_create: bool = True) -> bytes: ...
