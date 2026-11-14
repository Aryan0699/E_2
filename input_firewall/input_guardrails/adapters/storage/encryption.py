"""SQLCipher connection factory; there is deliberately no SQLite fallback."""
from typing import Protocol
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError

class Encryption(Protocol):
    def connect(self, path: str, key: bytes): ...

class SQLCipherEncryption:
    def connect(self, path: str, key: bytes):
        if len(key) != 32:
            raise GuardrailError('INVALID_VAULT_KEY')
        try:
            from sqlcipher3 import dbapi2
        except ImportError:
            raise DependencyUnavailable('SQLCIPHER_UNAVAILABLE') from None
        connection = None
        try:
            connection = dbapi2.connect(path, timeout=5, isolation_level=None, check_same_thread=False)
            # Raw random key, never supplied in logs, command lines or environment.
            connection.execute(f'''PRAGMA key = "x'{key.hex()}'"''')
            version = connection.execute('PRAGMA cipher_version').fetchone()
            if not version or not version[0]:
                raise GuardrailError('SQLCIPHER_NOT_ACTIVE')
            connection.execute('SELECT count(*) FROM sqlite_master').fetchone()
            connection.execute('PRAGMA temp_store=MEMORY')
            connection.execute('PRAGMA foreign_keys=ON')
            # DELETE avoids persistent WAL sidecars; rollback pages remain encrypted.
            connection.execute('PRAGMA journal_mode=DELETE')
            connection.execute('PRAGMA synchronous=FULL')
            return connection
        except Exception:
            if connection is not None:
                connection.close()
            raise GuardrailError('VAULT_ENCRYPTION_INIT_FAILED') from None
