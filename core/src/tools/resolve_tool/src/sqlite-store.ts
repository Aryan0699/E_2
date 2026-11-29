import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { ResolveError } from "./errors.js";
import type { PlaceholderLookup, ResolvedLookup, ResolveStore } from "./store.js";
import {
  Category,
  PLACEHOLDER_PREFIX,
  Source,
  type PlaceholderRecord,
  type ResolutionCandidate,
  type StoredResolution,
} from "./types.js";

const TABLE = "resolve_entries";
const resolvedPattern = /^<Resolved([1-9]\d*)>$/;
const resolverPattern = /^[a-z0-9_.:-]{1,64}$/;
const categoryValues = new Set<string>(Object.values(Category));

interface PlaceholderRow {
  placeholder_name: string;
  placeholder_value: string;
  tag: string;
  created_at: number;
}

interface ResolutionRow {
  tag: string;
  resolved_placeholder: string | null;
  resolved_index: number | null;
  resolved_value: string | null;
  resolver: string | null;
  resolved_at: number | null;
}

interface ResolvedRow extends ResolutionRow {
  placeholder_name: string;
}

function sourceValue(source: unknown): Source {
  if (source !== Source.USER && source !== Source.EXTERNAL) {
    throw new ResolveError("INVALID_SOURCE");
  }
  return source;
}

function categoryValue(value: unknown): Category {
  if (typeof value !== "string" || !categoryValues.has(value)) {
    throw new ResolveError("INVALID_CATEGORY");
  }
  return value as Category;
}

function validateNames(names: ReadonlySet<string>, pattern?: RegExp): void {
  if (names.size > 512) throw new ResolveError("RESOLVE_PLACEHOLDER_LIMIT");
  for (const name of names) {
    if (typeof name !== "string" || name.length > 128) {
      throw new ResolveError("RESOLVE_PLACEHOLDER_LIMIT");
    }
    if (pattern && !pattern.test(name)) {
      throw new ResolveError("INVALID_RESOLVED_PLACEHOLDER");
    }
  }
}

function marks(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

export interface SQLiteResolveStoreOptions {
  readonly initialize?: boolean;
}

export class SQLiteResolveStore implements ResolveStore {
  readonly #database: DatabaseSync;
  #closed = false;

  constructor(path: string, options: SQLiteResolveStoreOptions = {}) {
    const absolutePath = resolve(path);
    mkdirSync(dirname(absolutePath), { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(absolutePath);
    this.#database.exec("PRAGMA foreign_keys=ON");
    this.#database.exec("PRAGMA busy_timeout=50000");
    if (options.initialize ?? true) this.initializeSchema();
  }

  initializeSchema(): void {
    this.#ensureOpen();
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS ${TABLE} (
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
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        PRIMARY KEY(user_id, session_id, source, placeholder_name),
        UNIQUE(user_id, session_id, source, tag, placeholder_value),
        CHECK(
          (resolved_placeholder IS NULL AND resolved_index IS NULL
            AND resolved_value IS NULL AND resolver IS NULL AND resolved_at IS NULL)
          OR
          (resolved_placeholder IS NOT NULL AND resolved_index IS NOT NULL
            AND resolved_value IS NOT NULL AND resolver IS NOT NULL AND resolved_at IS NOT NULL)
        )
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_resolve_session_resolved
        ON ${TABLE}(user_id, session_id, source, resolved_placeholder)
        WHERE resolved_placeholder IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ix_resolve_session_lookup
        ON ${TABLE}(user_id, session_id, source, placeholder_name);
      CREATE INDEX IF NOT EXISTS ix_resolve_session_counter
        ON ${TABLE}(user_id, session_id, source, resolved_index);
    `);
  }

  seedPlaceholder(record: PlaceholderRecord): void {
    this.#ensureOpen();
    const prefix = PLACEHOLDER_PREFIX[record.category];
    if (!new RegExp(`^<${prefix}[1-9]\\d*>$`).test(record.placeholderName)) {
      throw new ResolveError("INVALID_PLACEHOLDER_RECORD");
    }
    const source = sourceValue(record.source);
    try {
      this.#database.prepare(`
        INSERT INTO ${TABLE}
          (user_id,session_id,source,placeholder_name,placeholder_value,tag,created_at)
        VALUES (?,?,?,?,?,?,?)
      `).run(
        record.userId,
        record.sessionId,
        source,
        record.placeholderName,
        record.placeholderValue,
        record.category,
        record.createdAt.getTime(),
      );
    } catch {
      throw new ResolveError("PLACEHOLDER_CONFLICT");
    }
  }

  async lookupPlaceholders(input: PlaceholderLookup): Promise<ReadonlyMap<string, PlaceholderRecord>> {
    this.#ensureOpen();
    if (input.placeholderNames.size === 0) return new Map();
    validateNames(input.placeholderNames);
    const source = sourceValue(input.source);
    const names = [...input.placeholderNames].sort();
    const rows = this.#database.prepare(`
      SELECT placeholder_name,placeholder_value,tag,created_at
      FROM ${TABLE}
      WHERE user_id=? AND session_id=? AND source=?
        AND placeholder_name IN (${marks(names.length)})
    `).all(input.userId, input.sessionId, source, ...names) as unknown as PlaceholderRow[];

    return new Map(rows.map((row) => [
      row.placeholder_name,
      {
        userId: input.userId,
        sessionId: input.sessionId,
        source,
        placeholderName: row.placeholder_name,
        placeholderValue: row.placeholder_value,
        category: categoryValue(row.tag),
        createdAt: new Date(row.created_at),
      },
    ]));
  }

  async persistResolutions(
    candidates: readonly ResolutionCandidate[],
  ): Promise<ReadonlyMap<string, StoredResolution>> {
    this.#ensureOpen();
    if (candidates.length === 0) return new Map();
    if (candidates.length > 512) throw new ResolveError("RESOLVE_PLACEHOLDER_LIMIT");

    const first = candidates[0]!;
    const source = sourceValue(first.source);
    const placeholders = new Set<string>();
    for (const candidate of candidates) {
      if (
        candidate.userId !== first.userId
        || candidate.sessionId !== first.sessionId
        || sourceValue(candidate.source) !== source
        || placeholders.has(candidate.sourcePlaceholder)
      ) {
        throw new ResolveError("RESOLUTION_SCOPE_MISMATCH");
      }
      placeholders.add(candidate.sourcePlaceholder);
      if (
        !candidate.resolvedValue
        || Buffer.byteLength(candidate.resolvedValue, "utf8") > 2_048
        || !resolverPattern.test(candidate.resolver)
      ) {
        throw new ResolveError("INVALID_RESOLUTION");
      }
    }

    const output = new Map<string, StoredResolution>();
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const indexRow = this.#database.prepare(`
        SELECT COALESCE(MAX(resolved_index),0)+1 AS next_index
        FROM ${TABLE} WHERE user_id=? AND session_id=? AND source=?
      `).get(first.userId, first.sessionId, source) as unknown as { next_index: number };
      let nextIndex = Number(indexRow.next_index);

      for (const candidate of candidates) {
        const row = this.#database.prepare(`
          SELECT tag,resolved_placeholder,resolved_index,resolved_value,resolver,resolved_at
          FROM ${TABLE}
          WHERE user_id=? AND session_id=? AND source=? AND placeholder_name=?
        `).get(
          first.userId,
          first.sessionId,
          source,
          candidate.sourcePlaceholder,
        ) as unknown as ResolutionRow | undefined;

        if (!row) throw new ResolveError("PLACEHOLDER_NOT_FOUND");
        const category = categoryValue(row.tag);
        if (category !== candidate.sourceCategory) {
          throw new ResolveError("PLACEHOLDER_CATEGORY_MISMATCH");
        }

        let stored: StoredResolution;
        if (row.resolved_placeholder === null) {
          const resolvedPlaceholder = `<Resolved${nextIndex}>`;
          const resolvedAt = new Date();
          this.#database.prepare(`
            UPDATE ${TABLE}
            SET resolved_placeholder=?,resolved_index=?,resolved_value=?,resolver=?,resolved_at=?
            WHERE user_id=? AND session_id=? AND source=? AND placeholder_name=?
          `).run(
            resolvedPlaceholder,
            nextIndex,
            candidate.resolvedValue,
            candidate.resolver,
            resolvedAt.getTime(),
            first.userId,
            first.sessionId,
            source,
            candidate.sourcePlaceholder,
          );
          stored = { candidate, resolvedPlaceholder, resolvedIndex: nextIndex, resolvedAt };
          nextIndex += 1;
        } else {
          if (
            row.resolved_index === null || row.resolved_value === null
            || row.resolver === null || row.resolved_at === null
          ) {
            throw new ResolveError("RESOLUTION_ROW_INVALID");
          }
          stored = {
            candidate: {
              userId: first.userId,
              sessionId: first.sessionId,
              source,
              sourcePlaceholder: candidate.sourcePlaceholder,
              sourceCategory: category,
              resolvedValue: row.resolved_value,
              resolver: row.resolver,
            },
            resolvedPlaceholder: row.resolved_placeholder,
            resolvedIndex: row.resolved_index,
            resolvedAt: new Date(row.resolved_at),
          };
        }
        output.set(candidate.sourcePlaceholder, stored);
      }
      this.#database.exec("COMMIT");
      return output;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      if (error instanceof ResolveError) throw error;
      throw new ResolveError("RESOLUTION_STORAGE_FAILED");
    }
  }

  async lookupResolved(input: ResolvedLookup): Promise<ReadonlyMap<string, StoredResolution>> {
    this.#ensureOpen();
    if (input.resolvedNames.size === 0) return new Map();
    validateNames(input.resolvedNames, resolvedPattern);
    const source = sourceValue(input.source);
    const names = [...input.resolvedNames].sort();
    const rows = this.#database.prepare(`
      SELECT placeholder_name,tag,resolved_placeholder,resolved_index,
             resolved_value,resolver,resolved_at
      FROM ${TABLE}
      WHERE user_id=? AND session_id=? AND source=?
        AND resolved_placeholder IN (${marks(names.length)})
    `).all(input.userId, input.sessionId, source, ...names) as unknown as ResolvedRow[];

    const output = new Map<string, StoredResolution>();
    for (const row of rows) {
      if (
        row.resolved_placeholder === null || row.resolved_index === null
        || row.resolved_value === null || row.resolver === null || row.resolved_at === null
      ) {
        throw new ResolveError("RESOLUTION_ROW_INVALID");
      }
      const candidate: ResolutionCandidate = {
        userId: input.userId,
        sessionId: input.sessionId,
        source,
        sourcePlaceholder: row.placeholder_name,
        sourceCategory: categoryValue(row.tag),
        resolvedValue: row.resolved_value,
        resolver: row.resolver,
      };
      output.set(row.resolved_placeholder, {
        candidate,
        resolvedPlaceholder: row.resolved_placeholder,
        resolvedIndex: row.resolved_index,
        resolvedAt: new Date(row.resolved_at),
      });
    }
    return output;
  }

  async close(): Promise<void> {
    if (!this.#closed) {
      this.#database.close();
      this.#closed = true;
    }
  }

  #ensureOpen(): void {
    if (this.#closed) throw new ResolveError("RESOLVE_STORE_CLOSED");
  }
}

export type SQLiteValue = SQLInputValue;
