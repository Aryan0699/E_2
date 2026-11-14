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
    Mapping, MappingIdentity, ResolutionIdentity, StoredResolution,
)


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
RESOLUTION_TABLE = 'tool_resolutions'
TABLES = (*MAPPING_TABLES, RESOLUTION_TABLE)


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
                    self._initialize_schema()
            finally:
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
            UNIQUE(user_id, session_id, source, tag, placeholder_value)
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
            self._create_resolution_table()
            self._connection.execute('PRAGMA user_version=4')
            existing = set(TABLES)
            version = 4
        if existing != set(TABLES) or version != 4:
            raise GuardrailError('VAULT_SCHEMA_UNSUPPORTED')
        self._validate_mapping_tables()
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
                (True, prefix + ('placeholder_value',)) not in indexes):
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

    def resolve(self, identities: list[MappingIdentity]) -> dict[MappingIdentity, Mapping]:
        """Reuse or allocate session placeholders inside one write transaction."""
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
                    next_index: dict[Category, int] = {}
                    for identity in identities:
                        table = table_for(identity.category)
                        scope = self._scope(identity)
                        row = self._connection.execute(
                            f'''SELECT placeholder_name, placeholder_value, created_at
                                FROM {table}
                                WHERE user_id=? AND session_id=?
                                  AND source=? AND tag=? AND placeholder_value=?''',
                            (*scope, identity.normalized_value),
                        ).fetchone()
                        if row is not None:
                            result[identity] = Mapping(
                                identity, row[0], row[1],
                                datetime.fromtimestamp(row[2], timezone.utc),
                            )
                            continue
                        if identity.category not in next_index:
                            prefix = PLACEHOLDER_PREFIX[identity.category]
                            rows = self._connection.execute(
                                f'''SELECT placeholder_name FROM {table}
                                    WHERE user_id=? AND session_id=?
                                      AND source=? AND tag=?''',
                                scope,
                            ).fetchall()
                            highest = 0
                            pattern = re.compile(r'^<' + re.escape(prefix) + r'(\d+)>$')
                            for stored in rows:
                                match = pattern.fullmatch(stored[0])
                                if match is None:
                                    raise GuardrailError('PLACEHOLDER_FORMAT_INVALID')
                                highest = max(highest, int(match.group(1)))
                            next_index[identity.category] = highest + 1
                        placeholder = (
                            f'<{PLACEHOLDER_PREFIX[identity.category]}'
                            f'{next_index[identity.category]}>'
                        )
                        next_index[identity.category] += 1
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

    @staticmethod
    def _source_value(source) -> str:
        value = getattr(source, 'value', source)
        if value not in ('USER', 'EXTERNAL'):
            raise GuardrailError('INVALID_SOURCE')
        return value

    def lookup_placeholders(self, *, user_id: str, session_id: str,
                            source, placeholder_names: set[str]) -> dict[str, Mapping]:
        """Look up Stage-4 placeholders across prompts in one trusted session."""
        if not placeholder_names:
            return {}
        if len(placeholder_names) > 512 or any(
            not isinstance(name, str) or len(name) > 128 for name in placeholder_names
        ):
            raise GuardrailError('RESOLVE_PLACEHOLDER_LIMIT')
        source_value = self._source_value(source)
        marks = ','.join('?' for _ in placeholder_names)
        values = tuple(sorted(placeholder_names))
        found: dict[str, Mapping] = {}
        with self._lock:
            try:
                for table in MAPPING_TABLES:
                    rows = self._connection.execute(
                        f'''SELECT placeholder_name, placeholder_value, tag, prompt_id, created_at
                            FROM {table}
                            WHERE user_id=? AND session_id=? AND source=?
                              AND placeholder_name IN ({marks})''',
                        (user_id, session_id, source_value, *values),
                    ).fetchall()
                    for name, value, tag, origin_prompt_id, created_at in rows:
                        category = Category(tag)
                        identity = MappingIdentity(
                            user_id, session_id, origin_prompt_id, source, category, value,
                        )
                        found[name] = Mapping(
                            identity, name, value,
                            datetime.fromtimestamp(created_at, timezone.utc),
                        )
                return found
            except GuardrailError:
                raise
            except Exception:
                raise GuardrailError('PLACEHOLDER_LOOKUP_FAILED') from None

    def persist_resolutions(self, identities: list[ResolutionIdentity]) -> dict[str, StoredResolution]:
        """Idempotently allocate encrypted <ResolvedN> mappings in one transaction."""
        if not identities:
            return {}
        if len(identities) > 512:
            raise GuardrailError('RESOLVE_PLACEHOLDER_LIMIT')
        scope = {
            (item.user_id, item.session_id, self._source_value(item.source))
            for item in identities
        }
        if len(scope) != 1 or len({item.source_placeholder for item in identities}) != len(identities):
            raise GuardrailError('RESOLUTION_SCOPE_MISMATCH')
        prefixes = '|'.join(re.escape(value) for value in PLACEHOLDER_PREFIX.values())
        source_pattern = re.compile(r'^<(?:' + prefixes + r')[1-9]\d*>$')
        if any(
            source_pattern.fullmatch(item.source_placeholder) is None
            or not item.resolved_value or len(item.resolved_value.encode('utf-8')) > 2048
            or not re.fullmatch(r'[a-z0-9_.:-]{1,64}', item.resolver)
            for item in identities
        ):
            raise GuardrailError('INVALID_RESOLUTION')
        user_id, session_id, source_value = next(iter(scope))
        now = datetime.now(timezone.utc)
        output: dict[str, StoredResolution] = {}
        with self._lock:
            try:
                with self._transaction():
                    rows = self._connection.execute(
                        f'''SELECT resolved_placeholder FROM {RESOLUTION_TABLE}
                            WHERE user_id=? AND session_id=? AND source=?''',
                        (user_id, session_id, source_value),
                    ).fetchall()
                    highest = 0
                    for row in rows:
                        match = re.fullmatch(r'<Resolved(\d+)>', row[0])
                        if match is None:
                            raise GuardrailError('RESOLVED_PLACEHOLDER_FORMAT_INVALID')
                        highest = max(highest, int(match.group(1)))
                    next_index = highest + 1
                    for identity in identities:
                        category = Category(identity.source_category)
                        source_row = self._connection.execute(
                            f'''SELECT tag FROM {table_for(category)}
                                WHERE user_id=? AND session_id=? AND source=?
                                  AND placeholder_name=?''',
                            (user_id, session_id, source_value,
                             identity.source_placeholder),
                        ).fetchone()
                        if source_row is None:
                            raise GuardrailError('PLACEHOLDER_NOT_FOUND')
                        if Category(source_row[0]) != category:
                            raise GuardrailError('PLACEHOLDER_CATEGORY_MISMATCH')
                        row = self._connection.execute(
                            f'''SELECT resolved_placeholder, resolved_value, tag, resolver, created_at
                                FROM {RESOLUTION_TABLE}
                                WHERE user_id=? AND session_id=? AND source=?
                                  AND source_placeholder=?''',
                            (user_id, session_id, source_value,
                             identity.source_placeholder),
                        ).fetchone()
                        if row is not None:
                            stored_identity = ResolutionIdentity(
                                user_id, session_id, identity.source,
                                identity.source_placeholder, Category(row[2]), row[1], row[3],
                            )
                            output[identity.source_placeholder] = StoredResolution(
                                stored_identity, row[0],
                                datetime.fromtimestamp(row[4], timezone.utc),
                            )
                            continue
                        resolved_name = f'<Resolved{next_index}>'
                        next_index += 1
                        self._connection.execute(
                            f'''INSERT INTO {RESOLUTION_TABLE}
                                (user_id, session_id, source, source_placeholder,
                                 resolved_placeholder, resolved_value, tag, resolver, created_at)
                                VALUES (?,?,?,?,?,?,?,?,?)''',
                            (
                                user_id, session_id, source_value,
                                identity.source_placeholder, resolved_name,
                                identity.resolved_value, category.value,
                                identity.resolver, now.timestamp(),
                            ),
                        )
                        output[identity.source_placeholder] = StoredResolution(
                            identity, resolved_name, now,
                        )
                return output
            except GuardrailError:
                raise
            except Exception:
                raise GuardrailError('RESOLUTION_STORAGE_FAILED') from None

    # Backward-compatible internal name while standalone resolver integrations use
    # the ResolveStore protocol's persist_resolutions method.
    resolve_tool_values = persist_resolutions

    def lookup_resolved(self, *, user_id: str, session_id: str,
                        source, resolved_names: set[str]) -> dict[str, StoredResolution]:
        """Trusted executor lookup; this method returns values and must not face the LLM."""
        if not resolved_names:
            return {}
        if len(resolved_names) > 512 or any(
            re.fullmatch(r'<Resolved[1-9]\d*>', name) is None for name in resolved_names
        ):
            raise GuardrailError('INVALID_RESOLVED_PLACEHOLDER')
        source_value = self._source_value(source)
        marks = ','.join('?' for _ in resolved_names)
        values = tuple(sorted(resolved_names))
        with self._lock:
            try:
                rows = self._connection.execute(
                    f'''SELECT source_placeholder, resolved_placeholder, resolved_value,
                               tag, resolver, created_at
                        FROM {RESOLUTION_TABLE}
                        WHERE user_id=? AND session_id=? AND source=?
                          AND resolved_placeholder IN ({marks})''',
                    (user_id, session_id, source_value, *values),
                ).fetchall()
                output = {}
                for source_name, resolved_name, value, tag, resolver, created_at in rows:
                    identity = ResolutionIdentity(
                        user_id, session_id, source, source_name,
                        Category(tag), value, resolver,
                    )
                    output[resolved_name] = StoredResolution(
                        identity, resolved_name,
                        datetime.fromtimestamp(created_at, timezone.utc),
                    )
                return output
            except GuardrailError:
                raise
            except Exception:
                raise GuardrailError('RESOLUTION_LOOKUP_FAILED') from None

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
