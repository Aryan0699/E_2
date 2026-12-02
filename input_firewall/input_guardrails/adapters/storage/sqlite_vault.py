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


MAPPING_TABLES = ('placeholders',)
COUNTER_TABLE = 'session_placeholder_counters'
LEGACY_RESOLUTION_TABLE = 'tool_resolutions'
TABLES = (*MAPPING_TABLES, COUNTER_TABLE)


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

    def _create_table(self) -> None:
        self._connection.execute('''CREATE TABLE placeholders (
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            wallet_address TEXT COLLATE BINARY,
            source TEXT NOT NULL CHECK(source IN ('USER', 'EXTERNAL')),
            placeholder TEXT NOT NULL COLLATE BINARY,
            value TEXT NOT NULL COLLATE BINARY,
            PRIMARY KEY(user_id, session_id, placeholder)
        )''')

    def _create_counter_table(self) -> None:
        allowed = self._allowed(set(Category))
        self._connection.execute(f'''CREATE TABLE {COUNTER_TABLE} (
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            tag TEXT NOT NULL CHECK(tag IN ({allowed})),
            next_index INTEGER NOT NULL CHECK(next_index > 0),
            PRIMARY KEY(user_id, session_id, tag)
        )''')

    def _initialize_schema(self) -> None:
        existing = {
            row[0] for row in self._connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            )
        }
        version = self._connection.execute('PRAGMA user_version').fetchone()[0]
        if not existing:
            self._create_table()
            self._create_counter_table()
            self._connection.execute('PRAGMA user_version=10')
            existing = set(TABLES)
            version = 10
        elif version == 5 and existing == {
            'web3_placeholders', 'personal_placeholders', COUNTER_TABLE, LEGACY_RESOLUTION_TABLE,
        }:
            self._create_table()
            try:
                for table in ('web3_placeholders', 'personal_placeholders'):
                    self._connection.execute(f'''INSERT INTO placeholders
                        (user_id, session_id, wallet_address, source, placeholder, value)
                        SELECT user_id, session_id, NULL,
                               CASE WHEN source='USER' THEN 'USER' ELSE 'EXTERNAL' END,
                               placeholder_name, placeholder_value
                        FROM {table} ORDER BY created_at, id''')
            except Exception:
                raise GuardrailError('VAULT_SCHEMA_UNSUPPORTED') from None
            self._connection.execute(f'''CREATE TABLE session_placeholder_counters_new (
                user_id TEXT NOT NULL COLLATE BINARY, session_id TEXT NOT NULL COLLATE BINARY,
                tag TEXT NOT NULL CHECK(tag IN ({self._allowed(set(Category))})),
                next_index INTEGER NOT NULL CHECK(next_index > 0),
                PRIMARY KEY(user_id, session_id, tag))''')
            self._connection.execute(f'''INSERT INTO session_placeholder_counters_new
                SELECT user_id, session_id, tag, MAX(next_index) FROM {COUNTER_TABLE}
                GROUP BY user_id, session_id, tag''')
            self._connection.execute(f'DROP TABLE {COUNTER_TABLE}')
            self._connection.execute(f'ALTER TABLE session_placeholder_counters_new RENAME TO {COUNTER_TABLE}')
            self._connection.execute('DROP TABLE web3_placeholders')
            self._connection.execute('DROP TABLE personal_placeholders')
            self._connection.execute('PRAGMA user_version=6')
            existing, version = {'placeholders', COUNTER_TABLE, LEGACY_RESOLUTION_TABLE}, 6
        if version == 6 and existing == {'placeholders', COUNTER_TABLE, LEGACY_RESOLUTION_TABLE}:
            try:
                self._connection.execute(f'''INSERT INTO placeholders
                    (user_id, session_id, wallet_address, source, placeholder, value)
                    SELECT user_id, session_id, NULL,
                           CASE WHEN source='USER' THEN 'USER' ELSE 'EXTERNAL' END,
                           resolved_placeholder, resolved_value FROM {LEGACY_RESOLUTION_TABLE} ORDER BY id''')
            except Exception:
                raise GuardrailError('VAULT_SCHEMA_UNSUPPORTED') from None
            self._connection.execute(f'DROP TABLE {LEGACY_RESOLUTION_TABLE}')
            self._connection.execute('PRAGMA user_version=8')
            existing, version = set(TABLES), 8
        if version == 7 and existing == set(TABLES):
            self._connection.execute('''CREATE TABLE placeholders_v8 (
                user_id TEXT NOT NULL COLLATE BINARY,
                session_id TEXT NOT NULL COLLATE BINARY,
                wallet_address TEXT COLLATE BINARY,
                source TEXT NOT NULL CHECK(source IN ('USER', 'EXTERNAL')),
                placeholder TEXT NOT NULL COLLATE BINARY,
                value TEXT NOT NULL COLLATE BINARY,
                PRIMARY KEY(user_id, session_id, placeholder)
            )''')
            self._connection.execute('''INSERT INTO placeholders_v8
                (user_id, session_id, wallet_address, source, placeholder, value)
                SELECT user_id,
                       session_id,
                       CASE WHEN wallet_address = '' THEN NULL ELSE wallet_address END,
                       CASE WHEN wallet_address IS NULL THEN 'EXTERNAL' ELSE 'USER' END,
                       placeholder,
                       value
                FROM placeholders''')
            self._connection.execute('DROP TABLE placeholders')
            self._connection.execute('ALTER TABLE placeholders_v8 RENAME TO placeholders')
            self._connection.execute('PRAGMA user_version=8')
            existing, version = set(TABLES), 8
        if version == 8 and existing == set(TABLES):
            self._connection.execute(f'''CREATE TABLE session_placeholder_counters_v9 (
                user_id TEXT NOT NULL COLLATE BINARY,
                session_id TEXT NOT NULL COLLATE BINARY,
                tag TEXT NOT NULL CHECK(tag IN ({self._allowed(set(Category))})),
                next_index INTEGER NOT NULL CHECK(next_index > 0),
                PRIMARY KEY(user_id, session_id, tag)
            )''')
            self._connection.execute(f'''INSERT INTO session_placeholder_counters_v9
                SELECT user_id, session_id, tag, next_index FROM {COUNTER_TABLE}''')
            self._connection.execute(f'DROP TABLE {COUNTER_TABLE}')
            self._connection.execute(f'ALTER TABLE session_placeholder_counters_v9 RENAME TO {COUNTER_TABLE}')
            self._connection.execute('PRAGMA user_version=9')
            version = 9
        if version == 9 and existing == set(TABLES):
            self._connection.execute(f'''CREATE TABLE session_placeholder_counters_v10 (
                user_id TEXT NOT NULL COLLATE BINARY, session_id TEXT NOT NULL COLLATE BINARY,
                tag TEXT NOT NULL CHECK(tag IN ({self._allowed(set(Category))})),
                next_index INTEGER NOT NULL CHECK(next_index > 0),
                PRIMARY KEY(user_id, session_id, tag)
            )''')
            self._connection.execute(f'''INSERT INTO session_placeholder_counters_v10
                SELECT user_id, session_id, tag, next_index FROM {COUNTER_TABLE}''')
            self._connection.execute(f'DROP TABLE {COUNTER_TABLE}')
            self._connection.execute(f'ALTER TABLE session_placeholder_counters_v10 RENAME TO {COUNTER_TABLE}')
            self._connection.execute('PRAGMA user_version=10')
            version = 10
        if existing != set(TABLES) or version != 10:
            raise GuardrailError('VAULT_SCHEMA_UNSUPPORTED')
        self._validate_mapping_tables()
        self._validate_counter_table()

    def _validate_mapping_tables(self) -> None:
        expected = {
            'user_id', 'session_id', 'wallet_address', 'source', 'placeholder', 'value',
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
            if (True, ('user_id', 'session_id', 'placeholder')) not in indexes:
                raise GuardrailError('VAULT_INDEX_INVALID')

    def _validate_counter_table(self) -> None:
        expected = {'user_id', 'session_id', 'tag', 'next_index'}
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
        if (True, ('user_id', 'session_id', 'tag')) not in indexes:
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
    def _scope(identity: MappingIdentity) -> tuple[str, str, str]:
        return (
            identity.user_id,
            identity.session_id,
            identity.category.value,
        )

    def resolve(self, identities: list[MappingIdentity], *,
                display_values: dict[MappingIdentity, str] | None = None) -> dict[MappingIdentity, Mapping]:
        """Allocate placeholders from durable session counters."""
        # display_values is accepted for interface compatibility; this in-process vault
        # does not store it (the core vault, reached through ipc_vault, does).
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
                        scope = self._scope(identity)
                        counter = self._connection.execute(
                            f'''SELECT next_index FROM {COUNTER_TABLE}
                                WHERE user_id=? AND session_id=? AND tag=?''',
                            scope,
                        ).fetchone()
                        if counter is None:
                            index = 1
                            self._connection.execute(
                                f'''INSERT INTO {COUNTER_TABLE}
                                    (user_id, session_id, tag, next_index)
                                    VALUES (?,?,?,?)''',
                                (*scope, 2),
                            )
                        else:
                            index = int(counter[0])
                            if index < 1:
                                raise GuardrailError('PLACEHOLDER_COUNTER_INVALID')
                            self._connection.execute(
                                f'''UPDATE {COUNTER_TABLE} SET next_index=?
                                    WHERE user_id=? AND session_id=? AND tag=?''',
                                (index + 1, *scope),
                            )
                        placeholder = f'<{PLACEHOLDER_PREFIX[identity.category]}{index}>'
                        self._connection.execute(
                            '''INSERT INTO placeholders
                                (user_id, session_id, wallet_address, source, placeholder, value)
                                VALUES (?,?,?,?,?,?)''',
                            (
                                identity.user_id, identity.session_id,
                                None if identity.source.value == 'EXTERNAL' else (identity.wallet_address.lower() if identity.wallet_address else None),
                                identity.source.value,
                                placeholder, identity.normalized_value,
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
