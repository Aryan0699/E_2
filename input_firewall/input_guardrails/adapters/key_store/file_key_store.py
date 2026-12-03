import os
import secrets
from pathlib import Path

from input_guardrails.core.exceptions import GuardrailError


class FileKeyStore:
    """Key files for containers with no OS credential store (DB_KEY_BACKEND=file).

    Same layout as core's FileKeyProvider (core/src/connectors/sqlcipher/keyProvider.ts):
    ``<DB_KEY_DIR>/<account>.key`` holding 64 hex characters, mode 0600, in a directory no one else can read.
    """

    def __init__(self, directory: str | os.PathLike[str], account: str):
        if len(account) != 64 or any(c not in '0123456789abcdef' for c in account):
            raise GuardrailError('INVALID_VAULT_KEY')
        self.directory = Path(directory)
        self.file = self.directory / f'{account}.key'

    def get_or_create_key(self, *, allow_create: bool = True) -> bytes:
        try:
            self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            if os.name == 'posix' and self.directory.stat().st_mode & 0o077:
                raise GuardrailError('KEYRING_ACCESS_FAILED')
            if not self.file.exists():
                if not allow_create:
                    raise GuardrailError('VAULT_KEY_MISSING')
                try:
                    fd = os.open(self.file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    with os.fdopen(fd, 'w') as out:
                        out.write(secrets.token_hex(32) + '\n')
                except FileExistsError:
                    pass  # another process created it first: use theirs
            if os.name == 'posix' and self.file.stat().st_mode & 0o077:
                raise GuardrailError('KEYRING_ACCESS_FAILED')
            key = bytes.fromhex(self.file.read_text().strip())
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('KEYRING_ACCESS_FAILED') from None
        if len(key) != 32:
            raise GuardrailError('INVALID_VAULT_KEY')
        return key
