import type { SqliteDatabase, SqliteStatement as Statement } from '../../connectors/sqlcipher/index.js';
import type { Logger } from '../../logger/logger.js';
import {
  CATEGORIES,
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
  ResolvedMapping,
} from './vault.types.js';

interface MappingStatements {
  findByValue: Statement;
  namesInScope: Statement;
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

  constructor(db: SqliteDatabase, logger: Logger) {
    this.#db = db;
    this.#logger = logger.child({ module: 'vault.repository' });
    if (!db.readonly) {
      for (const table of MAPPING_TABLES) {
        this.#statements.set(table, {
          findByValue: db.prepare(
            `SELECT placeholder_name, placeholder_value, created_at FROM ${table}
             WHERE user_id=? AND session_id=? AND source=? AND tag=? AND placeholder_value=?`,
          ),
          namesInScope: db
            .prepare(
              `SELECT placeholder_name FROM ${table}
               WHERE user_id=? AND session_id=? AND source=? AND tag=?`,
            )
            .pluck(),
          insert: db.prepare(
            `INSERT INTO ${table}
             (user_id, session_id, prompt_id, source, placeholder_name, placeholder_value, tag, created_at)
             VALUES (?,?,?,?,?,?,?,?)`,
          ),
        });
      }
    }
  }

  /**
   * Reuse or allocate session-scoped placeholders in one IMMEDIATE transaction.
   * Same semantics as SQLiteVault.resolve: an existing normalized value in the
   * (user, session, source, tag) scope keeps its placeholder; new values get the
   * next index for their category. Results are returned in input order.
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
          const nextIndex = new Map<Category, number>();
          return items.map((identity) => this.#resolveOne(identity, nextIndex, now));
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

  #resolveOne(identity: MappingIdentity, nextIndex: Map<Category, number>, now: number): ResolvedMapping {
    const statements = this.#statements.get(tableFor(identity.category));
    if (!statements) throw new VaultError('PLACEHOLDER_STORAGE_FAILED');
    const scope = [identity.userId, identity.sessionId, identity.source, identity.category] as const;

    const existing = statements.findByValue.get(...scope, identity.normalizedValue) as
      | { placeholder_name: string; placeholder_value: string; created_at: number }
      | undefined;
    if (existing) {
      return {
        placeholderName: existing.placeholder_name,
        placeholderValue: existing.placeholder_value,
        createdAt: existing.created_at,
        reused: true,
      };
    }

    const prefix = PLACEHOLDER_PREFIX[identity.category];
    let index = nextIndex.get(identity.category);
    if (index === undefined) {
      const pattern = new RegExp(`^<${escapeRegExp(prefix)}(\\d+)>$`);
      let highest = 0;
      for (const name of statements.namesInScope.all(...scope) as string[]) {
        const match = pattern.exec(name);
        if (!match) throw new VaultError('PLACEHOLDER_FORMAT_INVALID');
        highest = Math.max(highest, Number(match[1]));
      }
      index = highest + 1;
    }
    nextIndex.set(identity.category, index + 1);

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
        `SELECT id, user_id, session_id, prompt_id, source, placeholder_name, placeholder_value, tag, created_at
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
