import type { SqliteDatabase, SqliteStatement as Statement } from '../../connectors/sqlcipher/index.js';
import type { Logger } from '../../logger/logger.js';
import {
  CATEGORIES,
  COUNTER_TABLE,
  MAPPING_TABLES,
  PLACEHOLDER_PREFIX,
  RESOLUTION_TABLE,
  SOURCES,
  VAULT_TABLES,
  tableFor,
  type Category,
  type MappingTable,
  type VaultTable,
} from './vault.constants.js';
import { VaultError } from './vault.errors.js';
import type {
  MappingFilter,
  MappingIdentity,
  MappingRow,
  ResolutionFilter,
  ResolutionRow,
  NewResolution,
  ResolutionScope,
  ResolvedMapping,
} from './vault.types.js';

interface MappingStatements {
  findByValue: Statement;
  insert: Statement;
}

/**
 * Data access for the encrypted placeholder vault. Table names come only from
 * the fixed constant list; every value is a bound parameter.
 */
export class VaultRepository {
  readonly #db: SqliteDatabase;
  readonly #logger: Logger;
  readonly #statements = new Map<MappingTable, MappingStatements>();
  readonly #getCounter?: Statement;
  readonly #insertCounter?: Statement;
  readonly #updateCounter?: Statement;

  constructor(db: SqliteDatabase, logger: Logger) {
    this.#db = db;
    this.#logger = logger.child({ module: 'vault.repository' });
    if (!db.readonly) {
      for (const table of MAPPING_TABLES) {
        this.#statements.set(table, {
          findByValue: db.prepare(
            `SELECT placeholder_name, placeholder_value, created_at FROM ${table}
             WHERE user_id=? AND session_id=? AND prompt_id=? AND source=? AND tag=? AND placeholder_value=?`,
          ),
          insert: db.prepare(
            `INSERT INTO ${table}
             (user_id, session_id, prompt_id, source, placeholder_name, placeholder_value, tag, created_at, display_value)
             VALUES (?,?,?,?,?,?,?,?,?)`,
          ),
        });
      }
      this.#getCounter = db.prepare(
        `SELECT next_index FROM ${COUNTER_TABLE}
         WHERE user_id=? AND session_id=? AND source=? AND tag=?`,
      );
      this.#insertCounter = db.prepare(
        `INSERT INTO ${COUNTER_TABLE} (user_id, session_id, source, tag, next_index)
         VALUES (?,?,?,?,?)`,
      );
      this.#updateCounter = db.prepare(
        `UPDATE ${COUNTER_TABLE} SET next_index=?
         WHERE user_id=? AND session_id=? AND source=? AND tag=?`,
      );
    }
  }

  /**
   * Reuse within one prompt or allocate from durable session counters in one IMMEDIATE transaction.
   * Same semantics as SQLiteVault.resolve: an existing normalized value in the
   * (user, session, prompt, source, tag) scope keeps its placeholder; new values get the
   * next index for their category from the durable session counter. Results are returned in input order.
   */
  resolveMappings(identities: readonly MappingIdentity[]): ResolvedMapping[] {
    if (identities.length === 0) return [];
    this.#validateIdentities(identities);

    const started = performance.now();
    const now = Date.now() / 1000;
    let results: ResolvedMapping[];
    try {
      results = this.#db
        .transaction((items: readonly MappingIdentity[]) => {
          return items.map((identity) => this.#resolveOne(identity, now));
        })
        .immediate(identities);
    } catch (error) {
      if (error instanceof VaultError) {
        this.#logger.error({ code: error.code }, 'placeholder allocation rejected');
        throw error;
      }
      this.#logger.error({ err: error }, 'placeholder allocation failed; transaction rolled back');
      throw new VaultError('PLACEHOLDER_STORAGE_FAILED', { cause: error });
    }

    const byCategory: Record<string, number> = {};
    for (const identity of identities) byCategory[identity.category] = (byCategory[identity.category] ?? 0) + 1;
    this.#logger.info(
      {
        promptId: identities[0]!.promptId,
        total: results.length,
        allocated: results.filter((r) => !r.reused).length,
        reused: results.filter((r) => r.reused).length,
        byCategory,
        durationMs: +(performance.now() - started).toFixed(2),
      },
      'placeholders committed',
    );
    return results;
  }

  #resolveOne(identity: MappingIdentity, now: number): ResolvedMapping {
    const statements = this.#statements.get(tableFor(identity.category));
    if (!statements || !this.#getCounter || !this.#insertCounter || !this.#updateCounter) {
      throw new VaultError('PLACEHOLDER_STORAGE_FAILED');
    }

    const existing = statements.findByValue.get(
      identity.userId,
      identity.sessionId,
      identity.promptId,
      identity.source,
      identity.category,
      identity.normalizedValue,
    ) as { placeholder_name: string; placeholder_value: string; created_at: number } | undefined;
    if (existing) {
      return {
        placeholderName: existing.placeholder_name,
        placeholderValue: existing.placeholder_value,
        createdAt: existing.created_at,
        reused: true,
      };
    }

    const counterRow = this.#getCounter.get(
      identity.userId,
      identity.sessionId,
      identity.source,
      identity.category,
    ) as { next_index: number } | undefined;

    let index: number;
    if (counterRow === undefined) {
      index = 1;
      this.#insertCounter.run(
        identity.userId,
        identity.sessionId,
        identity.source,
        identity.category,
        2,
      );
    } else {
      index = Number(counterRow.next_index);
      if (index < 1) {
        throw new VaultError('PLACEHOLDER_COUNTER_INVALID');
      }
      this.#updateCounter.run(
        index + 1,
        identity.userId,
        identity.sessionId,
        identity.source,
        identity.category,
      );
    }

    const prefix = PLACEHOLDER_PREFIX[identity.category];
    const placeholderName = `<${prefix}${index}>`;
    statements.insert.run(
      identity.userId,
      identity.sessionId,
      identity.promptId,
      identity.source,
      placeholderName,
      identity.normalizedValue,
      identity.category,
      now,
      typeof identity.displayValue === 'string' ? identity.displayValue : null,
    );
    return { placeholderName, placeholderValue: identity.normalizedValue, createdAt: now, reused: false };
  }

  #validateIdentities(identities: readonly MappingIdentity[]): void {
    const seen = new Set<string>();
    const scopes = new Set<string>();
    for (const i of identities) {
      if (
        ![i.userId, i.sessionId, i.promptId].every((v) => typeof v === 'string' && v.trim().length > 0) ||
        typeof i.normalizedValue !== 'string' ||
        (i.displayValue !== undefined && i.displayValue !== null && typeof i.displayValue !== 'string') ||
        !SOURCES.includes(i.source) ||
        !CATEGORIES.includes(i.category)
      ) {
        throw new VaultError('INVALID_MAPPING_IDENTITY');
      }
      const key = JSON.stringify([i.userId, i.sessionId, i.promptId, i.source, i.category, i.normalizedValue]);
      if (seen.has(key)) throw new VaultError('DUPLICATE_MAPPING_IDENTITY');
      seen.add(key);
      scopes.add(JSON.stringify([i.userId, i.sessionId, i.promptId, i.source]));
    }
    if (scopes.size !== 1) throw new VaultError('MAPPING_SCOPE_MISMATCH');
  }

  // ---------------------------------------------------------------- queries

  listMappings(filter: MappingFilter): MappingRow[] {
    const tables = filter.table ? [filter.table] : MAPPING_TABLES;
    const rows: MappingRow[] = [];
    for (const table of tables) {
      const { clause, params } = whereClause({
        user_id: filter.userId,
        session_id: filter.sessionId,
        prompt_id: filter.promptId,
      });
      const found = this.#query(
        `SELECT id, user_id, session_id, prompt_id, source, placeholder_name, placeholder_value, tag, created_at, display_value
         FROM ${table} ${clause} ORDER BY created_at, id LIMIT ?`,
        [...params, filter.limit],
      ) as Omit<MappingRow, 'table'>[];
      rows.push(...found.map((row) => ({ table, ...row })));
    }
    return rows.sort((a, b) => a.created_at - b.created_at || a.id - b.id).slice(0, filter.limit);
  }

  listResolutions(filter: ResolutionFilter): ResolutionRow[] {
    const { clause, params } = whereClause({ user_id: filter.userId, session_id: filter.sessionId });
    return this.#query(
      `SELECT id, user_id, session_id, source, source_placeholder, resolved_placeholder,
              resolved_value, tag, resolver, created_at
       FROM ${RESOLUTION_TABLE} ${clause} ORDER BY created_at, id LIMIT ?`,
      [...params, filter.limit],
    ) as unknown as ResolutionRow[];
  }

  /**
   * Exact lookup for the reference resolver: rows of one user/session/source whose
   * resolved_placeholder is in `names`. Satisfies ResolutionLookup.
   */
  findResolutions(scope: ResolutionScope, names: readonly string[]): ResolutionRow[] {
    const unique = [...new Set(names)];
    if (unique.length === 0) return [];
    if (unique.length > 512) throw new VaultError('VAULT_QUERY_FAILED');
    return this.#query(
      `SELECT id, user_id, session_id, source, source_placeholder, resolved_placeholder,
              resolved_value, tag, resolver, created_at
       FROM ${RESOLUTION_TABLE}
       WHERE user_id=? AND session_id=? AND source=?
         AND resolved_placeholder IN (${unique.map(() => '?').join(',')})
       ORDER BY id`,
      [scope.userId, scope.sessionId, scope.source, ...unique],
    ) as unknown as ResolutionRow[];
  }

  /** Firewall mappings of one user/session/source, looked up by placeholder name (<Public_address1>). */
  findMappingsByName(scope: ResolutionScope, names: readonly string[]): MappingRow[] {
    const unique = [...new Set(names)];
    if (unique.length === 0) return [];
    if (unique.length > 512) throw new VaultError('VAULT_QUERY_FAILED');
    const rows: MappingRow[] = [];
    for (const table of MAPPING_TABLES) {
      const found = this.#query(
        `SELECT id, user_id, session_id, prompt_id, source, placeholder_name, placeholder_value, tag, created_at, display_value
         FROM ${table}
         WHERE user_id=? AND session_id=? AND source=?
           AND placeholder_name IN (${unique.map(() => '?').join(',')})
         ORDER BY id`,
        [scope.userId, scope.sessionId, scope.source, ...unique],
      ) as Omit<MappingRow, 'table'>[];
      rows.push(...found.map((row) => ({ table, ...row })));
    }
    return rows;
  }

  /**
   * Exact text the user typed for one firewall placeholder of this user/session/source, or
   * null when unknown (no such mapping, or a row written before display_value existed).
   */
  findDisplayValue(scope: ResolutionScope, placeholderName: string): string | null {
    const row = this.findMappingsByName(scope, [placeholderName])[0];
    return row?.display_value ?? null;
  }

  /**
   * Records resolutions in tool_resolutions, in one IMMEDIATE transaction. Idempotent: a
   * placeholder that was already resolved in this scope keeps its row and <ResolvedN>; new
   * ones get the next N for (user, session, source). Returns one row per entry, in input order.
   */
  recordResolutions(scope: ResolutionScope, entries: readonly NewResolution[]): ResolutionRow[] {
    if (entries.length === 0) return [];
    if (entries.length > 512) throw new VaultError('RESOLUTION_STORAGE_FAILED');
    const select = `SELECT id, user_id, session_id, source, source_placeholder, resolved_placeholder,
                           resolved_value, tag, resolver, created_at
                    FROM ${RESOLUTION_TABLE} WHERE user_id=? AND session_id=? AND source=? AND source_placeholder=?`;
    try {
      return this.#db
        .transaction((items: readonly NewResolution[]) => {
          const max = this.#db
            .prepare(
              `SELECT COALESCE(MAX(CAST(substr(resolved_placeholder, 10, length(resolved_placeholder) - 10) AS INTEGER)), 0) AS n
               FROM ${RESOLUTION_TABLE} WHERE user_id=? AND session_id=? AND source=?`,
            )
            .get(scope.userId, scope.sessionId, scope.source) as { n: number };
          let next = Number(max.n) + 1;
          const find = this.#db.prepare(select);
          const insert = this.#db.prepare(
            `INSERT INTO ${RESOLUTION_TABLE}
             (user_id, session_id, source, source_placeholder, resolved_placeholder, resolved_value, tag, resolver, created_at)
             VALUES (?,?,?,?,?,?,?,?,?)`,
          );
          return items.map((entry) => {
            const key = [scope.userId, scope.sessionId, scope.source, entry.sourcePlaceholder];
            const existing = find.get(...key) as ResolutionRow | undefined;
            if (existing) return existing;
            insert.run(...key, `<Resolved${next++}>`, entry.resolvedValue, entry.tag, entry.resolver, Date.now() / 1000);
            return find.get(...key) as ResolutionRow;
          });
        })
        .immediate(entries);
    } catch (error) {
      this.#logger.error({ err: error }, 'resolution write failed; transaction rolled back');
      throw new VaultError('RESOLUTION_STORAGE_FAILED', { cause: error });
    }
  }

  countRows(): Record<VaultTable, number> {
    const counts = {} as Record<VaultTable, number>;
    for (const table of VAULT_TABLES) {
      counts[table] = Number(this.#query(`SELECT count(*) AS n FROM ${table}`, [])[0]?.['n'] ?? 0);
    }
    return counts;
  }

  /** Ad-hoc read-only SQL for inspection tooling. Rejects anything that writes. */
  queryReadOnly(sql: string, params: unknown[] = []): Record<string, unknown>[] {
    let statement: Statement;
    try {
      statement = this.#db.prepare(sql);
    } catch (cause) {
      throw new VaultError('VAULT_QUERY_FAILED', { cause });
    }
    if (!statement.readonly || !statement.reader) throw new VaultError('VAULT_QUERY_NOT_READONLY');
    try {
      return statement.all(...params) as Record<string, unknown>[];
    } catch (cause) {
      throw new VaultError('VAULT_QUERY_FAILED', { cause });
    }
  }

  #query(sql: string, params: unknown[]): Record<string, unknown>[] {
    try {
      return this.#db.prepare(sql).all(...params) as Record<string, unknown>[];
    } catch (cause) {
      throw new VaultError('VAULT_QUERY_FAILED', { cause });
    }
  }
}

function whereClause(filters: Record<string, string | undefined>): { clause: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];
  for (const [column, value] of Object.entries(filters)) {
    if (value === undefined) continue;
    parts.push(`${column}=?`);
    params.push(value);
  }
  return { clause: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params };
}
