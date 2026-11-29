"""Encrypted vault with atomic session-scoped placeholder allocation."""
import os
import re
import stat
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock

from input_guardrails.adapters.key_store.base import KeyStore
from input_guardrails.adapters.storage.encryption import Encryption, SQLCipherEncryption
from input_guardrails.core.enums import Category, PLACEHOLDER_PREFIX
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import (
    Mapping, MappingIdentity,
)
from input_guardrails.security.file_lock import O_NOFOLLOW, fchmod_if_supported, lock_exclusive, unlock


WEB3_CATEGORIES = {
    Category.ETHEREUM_NAME,
    Category.PUBLIC_ADDRESS,
    Category.TRANSACTION_HASH,
}
PERSONAL_CATEGORIES = {
    Category.NUMBER,
    Category.PHONE_NUMBER,
    Category.CONTACT_NAME,
    Category.EMAIL_ID,
}
MAPPING_TABLES = ('web3_placeholders', 'personal_placeholders')
COUNTER_TABLE = 'session_placeholder_counters'
RESOLUTION_TABLE = 'tool_resolutions'
TABLES = (*MAPPING_TABLES, COUNTER_TABLE, RESOLUTION_TABLE)


def table_for(category: Category) -> str:
    category = Category(category)
    return 'web3_placeholders' if category in WEB3_CATEGORIES else 'personal_placeholders'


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
            lock_path = self.path.with_suffix('.init.lock')
            lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | O_NOFOLLOW, 0o600)
            locked = False
            try:
                fchmod_if_supported(lock_fd, 0o600)
                lock_exclusive(lock_fd)
                locked = True
                existing = self.path.exists() and self.path.stat().st_size > 0
                self._key = key_store.get_or_create_key(allow_create=not existing)
                fd = os.open(self.path, os.O_CREAT | os.O_RDWR | O_NOFOLLOW, 0o600)
                try:
                    if not stat.S_ISREG(os.fstat(fd).st_mode):
                        raise GuardrailError('UNSAFE_VAULT_PATH')
                    fchmod_if_supported(fd, 0o600)
                finally:
                    os.close(fd)
                self._connection = self._encryption.connect(str(self.path), self._key)
                with self._transaction():
                    self._initialize_schema()
            finally:
                # Closing releases a flock on Unix; Windows wants an explicit unlock first.
                if locked:
                    unlock(lock_fd)
                os.close(lock_fd)
        except GuardrailError:
            self.close()
            raise
        except Exception:
            self.close()
            raise GuardrailError('VAULT_INIT_FAILED') from None

    @staticmethod
    def _allowed(categories: set[Category]) -> str:
        return ','.join("'" + category.value + "'" for category in sorted(categories, key=str))

    def _create_table(self, table: str, categories: set[Category]) -> None:
        self._connection.execute(f'''CREATE TABLE {table} (
            id INTEGER PRIMARY KEY,
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            prompt_id TEXT NOT NULL COLLATE BINARY,
            source TEXT NOT NULL CHECK(source IN ('USER','EXTERNAL')),
            placeholder_name TEXT NOT NULL COLLATE BINARY,
            placeholder_value TEXT NOT NULL COLLATE BINARY,
            tag TEXT NOT NULL CHECK(tag IN ({self._allowed(categories)})),
            created_at REAL NOT NULL,
            UNIQUE(user_id, session_id, source, tag, placeholder_name),
            UNIQUE(user_id, session_id, prompt_id, source, tag, placeholder_value)
        )''')

    def _create_counter_table(self) -> None:
        allowed = self._allowed(set(Category))
        self._connection.execute(f'''CREATE TABLE {COUNTER_TABLE} (
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            source TEXT NOT NULL CHECK(source IN ('USER','EXTERNAL')),
            tag TEXT NOT NULL CHECK(tag IN ({allowed})),
            next_index INTEGER NOT NULL CHECK(next_index > 0),
            PRIMARY KEY(user_id, session_id, source, tag)
        )''')

    def _create_resolution_table(self) -> None:
        allowed = self._allowed(set(Category))
        self._connection.execute(f'''CREATE TABLE tool_resolutions (
            id INTEGER PRIMARY KEY,
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            source TEXT NOT NULL CHECK(source IN ('USER','EXTERNAL')),
            source_placeholder TEXT NOT NULL COLLATE BINARY,
            resolved_placeholder TEXT NOT NULL COLLATE BINARY,
            resolved_value TEXT NOT NULL COLLATE BINARY,
            tag TEXT NOT NULL CHECK(tag IN ({allowed})),
            resolver TEXT NOT NULL COLLATE BINARY,
            created_at REAL NOT NULL,
            UNIQUE(user_id, session_id, source, source_placeholder),
            UNIQUE(user_id, session_id, source, resolved_placeholder)
        )''')

    def _initialize_schema(self) -> None:
        existing = {
            row[0] for row in self._connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            )
        }
        version = self._connection.execute('PRAGMA user_version').fetchone()[0]
        if not existing:
            self._create_table('web3_placeholders', WEB3_CATEGORIES)
            self._create_table('personal_placeholders', PERSONAL_CATEGORIES)
            self._create_counter_table()
            self._create_resolution_table()
            self._connection.execute('PRAGMA user_version=5')
            existing = set(TABLES)
            version = 5
        if existing != set(TABLES) or version != 5:
            raise GuardrailError('VAULT_SCHEMA_UNSUPPORTED')
        self._validate_mapping_tables()
        self._validate_counter_table()
        self._validate_resolution_table()

    def _validate_mapping_tables(self) -> None:
        expected = {
            'id', 'user_id', 'session_id', 'prompt_id', 'source', 'placeholder_name',
            'placeholder_value', 'tag', 'created_at',
        }
        for table in MAPPING_TABLES:
            columns = {row[1] for row in self._connection.execute(f'PRAGMA table_info({table})')}
            if columns != expected:
                raise GuardrailError('VAULT_SCHEMA_UNSUPPORTED')
            indexes = []
            for row in self._connection.execute(f'PRAGMA index_list({table})'):
                name = row[1].replace('"', '""')
                columns = tuple(x[2] for x in self._connection.execute(f'PRAGMA index_info("{name}")'))
                indexes.append((bool(row[2]), columns))
            prefix = ('user_id', 'session_id', 'source', 'tag')
            if ((True, prefix + ('placeholder_name',)) not in indexes or
                (True, ('user_id', 'session_id', 'prompt_id', 'source',
                        'tag', 'placeholder_value')) not in indexes):
                raise GuardrailError('VAULT_INDEX_INVALID')

    def _validate_counter_table(self) -> None:
        expected = {'user_id', 'session_id', 'source', 'tag', 'next_index'}
        columns = {
            row[1] for row in self._connection.execute(
                f'PRAGMA table_info({COUNTER_TABLE})'
            )
        }
        if columns != expected:
            raise GuardrailError('VAULT_SCHEMA_UNSUPPORTED')
        indexes = []
        for row in self._connection.execute(f'PRAGMA index_list({COUNTER_TABLE})'):
            name = row[1].replace('"', '""')
            columns = tuple(
                item[2] for item in self._connection.execute(f'PRAGMA index_info("{name}")')
            )
            indexes.append((bool(row[2]), columns))
        if (True, ('user_id', 'session_id', 'source', 'tag')) not in indexes:
            raise GuardrailError('VAULT_INDEX_INVALID')

    def _validate_resolution_table(self) -> None:
        expected = {
            'id', 'user_id', 'session_id', 'source',
            'source_placeholder', 'resolved_placeholder', 'resolved_value',
            'tag', 'resolver', 'created_at',
        }
        columns = {
            row[1] for row in self._connection.execute(
                f'PRAGMA table_info({RESOLUTION_TABLE})'
            )
        }
        if columns != expected:
            raise GuardrailError('VAULT_SCHEMA_UNSUPPORTED')
        indexes = []
        for row in self._connection.execute(f'PRAGMA index_list({RESOLUTION_TABLE})'):
            name = row[1].replace('"', '""')
            columns = tuple(
                item[2] for item in self._connection.execute(f'PRAGMA index_info("{name}")')
            )
            indexes.append((bool(row[2]), columns))
        prefix = ('user_id', 'session_id', 'source')
        if ((True, prefix + ('source_placeholder',)) not in indexes or
            (True, prefix + ('resolved_placeholder',)) not in indexes):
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

    @staticmethod
    def _scope(identity: MappingIdentity) -> tuple[str, str, str, str]:
        return (
            identity.user_id,
            identity.session_id,
            identity.source.value,
            identity.category.value,
        )

    def resolve(self, identities: list[MappingIdentity], *,
                display_values: dict[MappingIdentity, str] | None = None) -> dict[MappingIdentity, Mapping]:
        """Reuse within one prompt or allocate from durable session counters."""
        # display_values is accepted for interface compatibility; this legacy in-process
        # vault keeps its v5 schema and does not store it.
        if len(set(identities)) != len(identities):
            raise GuardrailError('DUPLICATE_MAPPING_IDENTITY')
        if not identities:
            return {}
        request_scope = {
            (item.user_id, item.session_id, item.prompt_id, item.source) for item in identities
        }
        if len(request_scope) != 1:
            raise GuardrailError('MAPPING_SCOPE_MISMATCH')
        now = datetime.now(timezone.utc)
        result: dict[MappingIdentity, Mapping] = {}
        with self._lock:
            try:
                with self._transaction():
                    for identity in identities:
                        table = table_for(identity.category)
                        scope = self._scope(identity)
                        row = self._connection.execute(
                            f'''SELECT placeholder_name, placeholder_value, created_at
                                FROM {table}
                                WHERE user_id=? AND session_id=? AND prompt_id=?
                                  AND source=? AND tag=? AND placeholder_value=?''',
                            (
                                identity.user_id, identity.session_id, identity.prompt_id,
                                identity.source.value, identity.category.value,
                                identity.normalized_value,
                            ),
                        ).fetchone()
                        if row is not None:
                            result[identity] = Mapping(
                                identity, row[0], row[1],
                                datetime.fromtimestamp(row[2], timezone.utc),
                            )
                            continue
                        counter = self._connection.execute(
                            f'''SELECT next_index FROM {COUNTER_TABLE}
                                WHERE user_id=? AND session_id=? AND source=? AND tag=?''',
                            scope,
                        ).fetchone()
                        if counter is None:
                            index = 1
                            self._connection.execute(
                                f'''INSERT INTO {COUNTER_TABLE}
                                    (user_id, session_id, source, tag, next_index)
                                    VALUES (?,?,?,?,?)''',
                                (*scope, 2),
                            )
                        else:
                            index = int(counter[0])
                            if index < 1:
                                raise GuardrailError('PLACEHOLDER_COUNTER_INVALID')
                            self._connection.execute(
                                f'''UPDATE {COUNTER_TABLE} SET next_index=?
                                    WHERE user_id=? AND session_id=? AND source=? AND tag=?''',
                                (index + 1, *scope),
                            )
                        placeholder = f'<{PLACEHOLDER_PREFIX[identity.category]}{index}>'
                        self._connection.execute(
                            f'''INSERT INTO {table}
                                (user_id, session_id, prompt_id, source,
                                 placeholder_name, placeholder_value, tag, created_at)
                                VALUES (?,?,?,?,?,?,?,?)''',
                            (
                                identity.user_id, identity.session_id, identity.prompt_id,
                                identity.source.value, placeholder, identity.normalized_value,
                                identity.category.value, now.timestamp(),
                            ),
                        )
                        result[identity] = Mapping(
                            identity, placeholder, identity.normalized_value, now,
                        )
                return result
            except GuardrailError:
                raise
            except Exception:
                raise GuardrailError('PLACEHOLDER_STORAGE_FAILED') from None

    def diagnostics(self) -> dict:
        """Schema/encryption metadata only; never return mapping rows or keys."""
        with self._lock:
            try:
                return {
                    'cipher_version': self._connection.execute('PRAGMA cipher_version').fetchone()[0],
                    'cipher_integrity_errors': len(
                        self._connection.execute('PRAGMA cipher_integrity_check').fetchall()
                    ),
                    'schema_version': self._connection.execute('PRAGMA user_version').fetchone()[0],
                    'tables': sorted(
                        row[0] for row in self._connection.execute(
                            "SELECT name FROM sqlite_master "
                            "WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                        )
                    ),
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
