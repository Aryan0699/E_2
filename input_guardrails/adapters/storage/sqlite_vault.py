"""Encrypted eight-table vault with short, conflict-rejecting transactions."""
import os
import stat
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from input_guardrails.adapters.storage.encryption import SQLCipherEncryption, Encryption
from input_guardrails.adapters.key_store.base import KeyStore
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import Mapping, MappingIdentity


def timestamp(now: datetime) -> float:
    if now.tzinfo is None or now.utcoffset() is None:
        raise GuardrailError('AWARE_TIMESTAMP_REQUIRED')
    return now.astimezone(timezone.utc).timestamp()


class SQLiteVault:
    def __init__(self, path: Path, key_store: KeyStore, encryption: Encryption | None = None):
        self._lock = RLock()
        self._connection = None
        self._key = b''
        self._encryption = encryption or SQLCipherEncryption()
        self.path = Path(path).absolute()
        try:
            self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if self.path.resolve() != self.path:
                raise GuardrailError('UNSAFE_VAULT_PATH')
            os.chmod(self.path.parent, 0o700)
            # O_NOFOLLOW and private precreation prevent symlink/permission races.
            lock_path = self.path.with_suffix('.init.lock')
            lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            try:
                os.fchmod(lock_fd, 0o600)
                import fcntl
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
                existing = self.path.exists() and self.path.stat().st_size > 0
                self._key = key_store.get_or_create_key(allow_create=not existing)
                fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
                try:
                    if not stat.S_ISREG(os.fstat(fd).st_mode):
                        raise GuardrailError('UNSAFE_VAULT_PATH')
                    os.fchmod(fd, 0o600)
                finally:
                    os.close(fd)
                self._connection = self._encryption.connect(str(self.path), self._key)
                with self._transaction():
                    for category in Category:
                        self._initialize_table(category)
            finally:
                os.close(lock_fd)
        except GuardrailError:
            self.close()
            raise
        except Exception:
            self.close()
            raise GuardrailError('VAULT_INIT_FAILED') from None

    def _create_table(self, table: str) -> None:
        # Table names are generated internally from the Category enum only.
        self._connection.execute(f'''CREATE TABLE {table} (
            id INTEGER PRIMARY KEY,
            original_value TEXT NOT NULL COLLATE BINARY,
            placeholder TEXT NOT NULL UNIQUE,
            user_id TEXT NOT NULL COLLATE BINARY,
            tag TEXT NOT NULL CHECK(tag IN ('USER','EXTERNAL')),
            created_at REAL NOT NULL,
            expires_at REAL NOT NULL CHECK(expires_at > created_at),
            UNIQUE(user_id, tag, original_value))''')

    def _initialize_table(self, category: Category) -> None:
        table = category.value
        columns = {row[1] for row in self._connection.execute(f'PRAGMA table_info({table})')}
        expected = {'id', 'original_value', 'placeholder', 'user_id', 'tag', 'created_at', 'expires_at'}
        if not columns:
            self._create_table(table)
        elif columns == expected | {'lookup_hmac'}:
            # Migrate legacy vaults without decrypting to a plaintext file. All eight
            # tables migrate in the caller's one transaction; any conflict rolls back.
            replacement = table + '_direct_migration'
            self._create_table(replacement)
            self._connection.execute(f'''INSERT INTO {replacement}
                (id, original_value, placeholder, user_id, tag, created_at, expires_at)
                SELECT id, original_value, placeholder, user_id, tag, created_at, expires_at
                FROM {table}''')
            self._connection.execute(f'DROP TABLE {table}')
            self._connection.execute(f'ALTER TABLE {replacement} RENAME TO {table}')
        elif columns != expected:
            raise GuardrailError('VAULT_SCHEMA_UNSUPPORTED')
        self._connection.execute(f'CREATE INDEX IF NOT EXISTS idx_{table}_expiry ON {table}(expires_at)')
        # Verify actual indexes rather than relying only on CREATE IF NOT EXISTS.
        indexes = []
        for row in self._connection.execute(f'PRAGMA index_list({table})').fetchall():
            name = row[1].replace('"', '""')
            columns = tuple(x[2] for x in self._connection.execute(f'PRAGMA index_info("{name}")'))
            indexes.append((bool(row[2]), columns, bool(row[4])))
        if ((True, ('user_id', 'tag', 'original_value'), False) not in indexes
            or (True, ('placeholder',), False) not in indexes
            or not any(cols == ('expires_at',) and not partial for _, cols, partial in indexes)):
            raise GuardrailError('VAULT_INDEX_INVALID')

    @contextmanager
    def _transaction(self):
        if self._connection is None:
            raise GuardrailError('VAULT_CLOSED')
        self._connection.execute('BEGIN IMMEDIATE')
        try:
            yield
            self._connection.execute('COMMIT')
        except BaseException:
            self._connection.execute('ROLLBACK')
            raise

    def _lookup(self, identity: MappingIdentity, now: datetime) -> Mapping | None:
        row = self._connection.execute(
            f'SELECT placeholder, created_at, expires_at FROM {Category(identity.category).value} '
            'WHERE user_id=? AND tag=? AND original_value=? AND expires_at>?',
            (identity.user_id, identity.tag.value, identity.normalized_value, timestamp(now))).fetchone()
        if row is None:
            return None
        return Mapping(identity, row[0], datetime.fromtimestamp(row[1], timezone.utc),
                       datetime.fromtimestamp(row[2], timezone.utc))

    def lookup(self, identity: MappingIdentity, now: datetime) -> Mapping | None:
        with self._lock:
            try:
                if self._connection is None:
                    raise GuardrailError('VAULT_CLOSED')
                return self._lookup(identity, now)
            except GuardrailError:
                raise
            except Exception:
                raise GuardrailError('VAULT_LOOKUP_FAILED') from None

    def commit(self, pending: list[Mapping], now: datetime) -> dict[MappingIdentity, Mapping]:
        """Reject conflicts atomically: caller must rescan a fresh Stage-3 request.

        No identifier substitution occurs after classification and no mappings
        survive a failed/conflicting commit. No lock is held during inference.
        """
        result = {}
        with self._lock:
            try:
                with self._transaction():
                    for mapping in pending:
                        identity = mapping.identity
                        if not mapping.valid_at(now):
                            raise GuardrailError('MAPPING_EXPIRED_RETRY')
                        existing = self._lookup(identity, now)
                        if existing:
                            if existing.placeholder != mapping.placeholder:
                                raise GuardrailError('MAPPING_CONFLICT_RETRY')
                            result[identity] = existing
                            continue
                        table = Category(identity.category).value
                        self._connection.execute(
                            f'DELETE FROM {table} WHERE user_id=? AND tag=? AND original_value=? AND expires_at<=?',
                            (identity.user_id, identity.tag.value, identity.normalized_value, timestamp(now)))
                        self._connection.execute(f'''INSERT INTO {table}
                            (original_value, placeholder, user_id, tag, created_at, expires_at)
                            VALUES (?,?,?,?,?,?)''',
                            (identity.normalized_value, mapping.placeholder, identity.user_id,
                             identity.tag.value, timestamp(mapping.created_at), timestamp(mapping.expires_at)))
                        result[identity] = mapping
                return result
            except GuardrailError:
                raise
            except Exception:
                raise GuardrailError('VAULT_COMMIT_FAILED') from None

    def cleanup(self, now: datetime) -> int:
        with self._lock:
            try:
                count = 0
                with self._transaction():
                    for category in Category:
                        count += self._connection.execute(f'DELETE FROM {category.value} WHERE expires_at<=?', (timestamp(now),)).rowcount
                return count
            except GuardrailError:
                raise
            except Exception:
                raise GuardrailError('VAULT_CLEANUP_FAILED') from None

    def diagnostics(self) -> dict:
        """Schema/encryption metadata only, never entity rows or keys."""
        with self._lock:
            try:
                return {
                    'cipher_version': self._connection.execute('PRAGMA cipher_version').fetchone()[0],
                    'cipher_integrity_errors': len(self._connection.execute('PRAGMA cipher_integrity_check').fetchall()),
                    'tables': sorted(row[0] for row in self._connection.execute("SELECT name FROM sqlite_master WHERE type='table'")),
                    'database_mode': oct(self.path.stat().st_mode & 0o777),
                    'directory_mode': oct(self.path.parent.stat().st_mode & 0o777),
                }
            except Exception:
                raise GuardrailError('VAULT_DIAGNOSTICS_FAILED') from None

    def close(self) -> None:
        with self._lock:
            if self._connection is not None:
                self._connection.close()
                self._connection = None
            self._key = b''
