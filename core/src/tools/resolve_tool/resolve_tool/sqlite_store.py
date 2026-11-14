import re
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock

from resolve_tool.enums import Category, PLACEHOLDER_PREFIX, Source
from resolve_tool.errors import ResolveError
from resolve_tool.models import PlaceholderRecord, ResolutionCandidate, StoredResolution


TABLE = "resolve_entries"
_RESOLVED = re.compile(r"<Resolved([1-9]\d*)>")


class SQLiteResolveStore:
    """Single-table SQLite store using session-scoped resolution lookups."""

    def __init__(self, path: str | Path, *, initialize: bool = True):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = RLock()
        self._connection = sqlite3.connect(self.path, isolation_level=None, check_same_thread=False)
        self._connection.execute("PRAGMA foreign_keys=ON")
        self._connection.execute("PRAGMA busy_timeout=5000")
        if initialize:
            self.initialize_schema()

    def initialize_schema(self) -> None:
        with self._lock:
            self._connection.executescript(f"""
                CREATE TABLE IF NOT EXISTS {TABLE} (
                    user_id TEXT NOT NULL COLLATE BINARY,
                    session_id TEXT NOT NULL COLLATE BINARY,
                    source TEXT NOT NULL CHECK(source IN ('USER','EXTERNAL')),
                    placeholder_name TEXT NOT NULL,
                    placeholder_value TEXT NOT NULL,
                    tag TEXT NOT NULL,
                    resolved_placeholder TEXT,
                    resolved_index INTEGER,
                    resolved_value TEXT,
                    resolver TEXT,
                    created_at REAL NOT NULL,
                    resolved_at REAL,
                    PRIMARY KEY(user_id, session_id, source, placeholder_name),
                    UNIQUE(user_id, session_id, source, tag, placeholder_value),
                    CHECK((resolved_placeholder IS NULL AND resolved_index IS NULL
                           AND resolved_value IS NULL AND resolver IS NULL AND resolved_at IS NULL)
                       OR (resolved_placeholder IS NOT NULL AND resolved_index IS NOT NULL
                           AND resolved_value IS NOT NULL AND resolver IS NOT NULL
                           AND resolved_at IS NOT NULL))
                );
                CREATE UNIQUE INDEX IF NOT EXISTS uq_resolve_session_resolved
                ON {TABLE}(user_id, session_id, source, resolved_placeholder)
                WHERE resolved_placeholder IS NOT NULL;
                CREATE INDEX IF NOT EXISTS ix_resolve_session_lookup
                ON {TABLE}(user_id, session_id, source, placeholder_name);
                CREATE INDEX IF NOT EXISTS ix_resolve_session_counter
                ON {TABLE}(user_id, session_id, source, resolved_index);
            """)

    @contextmanager
    def _transaction(self):
        self._connection.execute("BEGIN IMMEDIATE")
        try:
            yield
            self._connection.execute("COMMIT")
        except BaseException:
            self._connection.execute("ROLLBACK")
            raise

    @staticmethod
    def _source(source) -> Source:
        try:
            return Source(source)
        except (TypeError, ValueError):
            raise ResolveError("INVALID_SOURCE") from None

    @staticmethod
    def _validate_names(names: set[str], pattern: re.Pattern | None = None) -> None:
        if len(names) > 512 or any(not isinstance(name, str) or len(name) > 128 for name in names):
            raise ResolveError("RESOLVE_PLACEHOLDER_LIMIT")
        if pattern is not None and any(pattern.fullmatch(name) is None for name in names):
            raise ResolveError("INVALID_RESOLVED_PLACEHOLDER")

    def seed_placeholder(self, record: PlaceholderRecord) -> None:
        """Integration helper for the upstream producer of placeholder mappings."""
        prefix = PLACEHOLDER_PREFIX.get(record.category)
        if prefix is None or re.fullmatch(rf"<{re.escape(prefix)}[1-9]\d*>", record.placeholder_name) is None:
            raise ResolveError("INVALID_PLACEHOLDER_RECORD")
        source = self._source(record.source)
        with self._lock:
            try:
                self._connection.execute(
                    f"""INSERT INTO {TABLE}
                    (user_id,session_id,source,placeholder_name,placeholder_value,tag,created_at)
                        VALUES (?,?,?,?,?,?,?)""",
                    (record.user_id, record.session_id, source.value, record.placeholder_name,
                     record.placeholder_value, record.category.value, record.created_at.timestamp()),
                )
            except sqlite3.IntegrityError:
                raise ResolveError("PLACEHOLDER_CONFLICT") from None

    def lookup_placeholders(self, *, user_id: str, session_id: str, source,
                            placeholder_names: set[str]) -> dict[str, PlaceholderRecord]:
        if not placeholder_names:
            return {}
        self._validate_names(placeholder_names)
        parsed_source = self._source(source)
        marks = ",".join("?" for _ in placeholder_names)
        with self._lock:
            rows = self._connection.execute(
                f"""SELECT placeholder_name,placeholder_value,tag,created_at
                    FROM {TABLE}
                    WHERE user_id=? AND session_id=? AND source=?
                      AND placeholder_name IN ({marks})""",
                (user_id, session_id, parsed_source.value, *sorted(placeholder_names)),
            ).fetchall()
        return {
            row[0]: PlaceholderRecord(
                user_id, session_id, parsed_source, row[0], row[1], Category(row[2]),
                datetime.fromtimestamp(row[3], timezone.utc),
            )
            for row in rows
        }

    def persist_resolutions(self, candidates: list[ResolutionCandidate]) -> dict[str, StoredResolution]:
        if not candidates:
            return {}
        if len(candidates) > 512:
            raise ResolveError("RESOLVE_PLACEHOLDER_LIMIT")
        scopes = {(c.user_id, c.session_id, self._source(c.source)) for c in candidates}
        if len(scopes) != 1 or len({c.source_placeholder for c in candidates}) != len(candidates):
            raise ResolveError("RESOLUTION_SCOPE_MISMATCH")
        if any(not c.resolved_value or len(c.resolved_value.encode()) > 2048
               or re.fullmatch(r"[a-z0-9_.:-]{1,64}", c.resolver) is None for c in candidates):
            raise ResolveError("INVALID_RESOLUTION")
        user_id, session_id, source = next(iter(scopes))
        output: dict[str, StoredResolution] = {}
        now = datetime.now(timezone.utc)
        with self._lock:
            try:
                with self._transaction():
                    next_index = self._connection.execute(
                        f"""SELECT COALESCE(MAX(resolved_index),0)+1 FROM {TABLE}
                            WHERE user_id=? AND session_id=? AND source=?""",
                        (user_id, session_id, source.value),
                    ).fetchone()[0]
                    for candidate in candidates:
                        row = self._connection.execute(
                            f"""SELECT tag,resolved_placeholder,resolved_index,resolved_value,
                                       resolver,resolved_at
                                FROM {TABLE}
                                WHERE user_id=? AND session_id=? AND source=?
                                  AND placeholder_name=?""",
                            (user_id, session_id, source.value, candidate.source_placeholder),
                        ).fetchone()
                        if row is None:
                            raise ResolveError("PLACEHOLDER_NOT_FOUND")
                        if Category(row[0]) != candidate.source_category:
                            raise ResolveError("PLACEHOLDER_CATEGORY_MISMATCH")
                        if row[1] is None:
                            resolved_name = f"<Resolved{next_index}>"
                            self._connection.execute(
                                f"""UPDATE {TABLE}
                                    SET resolved_placeholder=?,resolved_index=?,resolved_value=?,
                                        resolver=?,resolved_at=?
                                    WHERE user_id=? AND session_id=? AND source=?
                                      AND placeholder_name=?""",
                                (resolved_name, next_index, candidate.resolved_value,
                                 candidate.resolver, now.timestamp(), user_id, session_id,
                                 source.value, candidate.source_placeholder),
                            )
                            stored_candidate = candidate
                            stored_at = now
                            stored_index = next_index
                            next_index += 1
                        else:
                            resolved_name, stored_index = row[1], row[2]
                            stored_candidate = ResolutionCandidate(
                                user_id, session_id, source, candidate.source_placeholder,
                                Category(row[0]), row[3], row[4],
                            )
                            stored_at = datetime.fromtimestamp(row[5], timezone.utc)
                        output[candidate.source_placeholder] = StoredResolution(
                            stored_candidate, resolved_name, stored_index, stored_at,
                        )
                return output
            except ResolveError:
                raise
            except sqlite3.Error:
                raise ResolveError("RESOLUTION_STORAGE_FAILED") from None

    def lookup_resolved(self, *, user_id: str, session_id: str, source,
                        resolved_names: set[str]) -> dict[str, StoredResolution]:
        if not resolved_names:
            return {}
        self._validate_names(resolved_names, _RESOLVED)
        parsed_source = self._source(source)
        marks = ",".join("?" for _ in resolved_names)
        with self._lock:
            rows = self._connection.execute(
                f"""SELECT placeholder_name,tag,resolved_placeholder,resolved_index,
                           resolved_value,resolver,resolved_at
                    FROM {TABLE}
                    WHERE user_id=? AND session_id=? AND source=?
                      AND resolved_placeholder IN ({marks})""",
                (user_id, session_id, parsed_source.value, *sorted(resolved_names)),
            ).fetchall()
        result = {}
        for row in rows:
            candidate = ResolutionCandidate(
                user_id, session_id, parsed_source, row[0], Category(row[1]), row[4], row[5],
            )
            result[row[2]] = StoredResolution(
                candidate, row[2], row[3], datetime.fromtimestamp(row[6], timezone.utc),
            )
        return result

    def close(self) -> None:
        with self._lock:
            if self._connection is not None:
                self._connection.close()
                self._connection = None

