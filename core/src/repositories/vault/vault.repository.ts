import type { SqliteDatabase, SqliteStatement as Statement } from '../../connectors/sqlcipher/index.js';
import type { Logger } from '../../logger/logger.js';
import {
  CATEGORIES,
  COUNTER_TABLE,
  PLACEHOLDER_PREFIX,
  PLACEHOLDER_TABLE,
  SOURCES,
  VAULT_TABLES,
  categoryForPlaceholder,
  type Category,
  type VaultTable,
} from './vault.constants.js';
import { VaultError } from './vault.errors.js';
import type {
  MappingFilter,
  MappingIdentity,
  MappingRow,
  ResolutionScope,
  ResolvedMapping,
} from './vault.types.js';

/**
 * Data access for the encrypted placeholder vault. Table names come only from
 * the fixed constant list; every value is a bound parameter.
 */
export class VaultRepository {
  readonly #db: SqliteDatabase;
  readonly #logger: Logger;
  readonly #insertMapping?: Statement;
  readonly #getCounter?: Statement;
  readonly #insertCounter?: Statement;
  readonly #updateCounter?: Statement;

  constructor(db: SqliteDatabase, logger: Logger) {
    this.#db = db;
    this.#logger = logger.child({ module: 'vault.repository' });
    if (!db.readonly) {
      this.#insertMapping = db.prepare(
        `INSERT INTO ${PLACEHOLDER_TABLE}
         (user_id, session_id, wallet_address, source, placeholder, value, display_value)
         VALUES (?,?,?,?,?,?,?)`,
      );
      this.#getCounter = db.prepare(
        `SELECT next_index FROM ${COUNTER_TABLE}
         WHERE user_id=? AND session_id=? AND tag=?`,
      );
      this.#insertCounter = db.prepare(
        `INSERT INTO ${COUNTER_TABLE} (user_id, session_id, tag, next_index)
         VALUES (?,?,?,?)`,
      );
      this.#updateCounter = db.prepare(
        `UPDATE ${COUNTER_TABLE} SET next_index=?
         WHERE user_id=? AND session_id=? AND tag=?`,
      );
    }
  }

  /**
   * Allocate names from durable session counters in one IMMEDIATE transaction.
   * The five-column table has no prompt ID, so retries allocate a new name.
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
        this.#logger.warn({ code: error.code, message: error.message }, 'placeholder allocation rejected');
        throw error;
      }
      this.#logger.error({ code: 'PLACEHOLDER_STORAGE_FAILED', err: error }, 'placeholder allocation failed; transaction rolled back');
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
    if (!this.#insertMapping || !this.#getCounter || !this.#insertCounter || !this.#updateCounter) {
      throw new VaultError('PLACEHOLDER_STORAGE_FAILED');
    }

    const index = this.#nextIndex(identity, identity.category);
    const prefix = PLACEHOLDER_PREFIX[identity.category];
    const placeholderName = `<${prefix}${index}>`;
    this.#insertMapping.run(
      identity.userId,
      identity.sessionId,
      identity.source === 'EXTERNAL' ? null : (identity.walletAddress ? identity.walletAddress.toLowerCase() : null),
      identity.source,
      placeholderName,
      identity.normalizedValue,
      identity.source === 'EXTERNAL' ? null : (identity.displayValue ?? null),
    );
    return { placeholderName, placeholderValue: identity.normalizedValue, createdAt: now, reused: false };
  }

  /**
   * Takes the next index from the durable (user, session, category) counter and advances it.
   * Must run inside an IMMEDIATE transaction so no other writer can take the same index.
   */
  #nextIndex(scope: ResolutionScope, category: Category): number {
    if (!this.#getCounter || !this.#insertCounter || !this.#updateCounter) {
      throw new VaultError('PLACEHOLDER_STORAGE_FAILED');
    }
    const counterRow = this.#getCounter.get(scope.userId, scope.sessionId, category) as
      | { next_index: number }
      | undefined;

    if (counterRow === undefined) {
      this.#insertCounter.run(scope.userId, scope.sessionId, category, 2);
      return 1;
    }
    const index = Number(counterRow.next_index);
    if (index < 1) {
      throw new VaultError('PLACEHOLDER_COUNTER_INVALID');
    }
    this.#updateCounter.run(index + 1, scope.userId, scope.sessionId, category);
    return index;
  }

  /**
   * Reserves the next placeholder name of a category (e.g. <Placeholder_Number7>) from the same durable
   * session counter the firewall allocates from, without storing a mapping. Used by reference_calculator,
   * which keeps the value in its own table: sharing the counter guarantees its names never collide with
   * firewall placeholders. Read and advance happen in one IMMEDIATE transaction. An index reserved but
   * never stored (the caller failed afterwards) is only a gap in the numbering.
   */
  reserveIndex(scope: ResolutionScope, category: Category): { index: number; placeholderName: string } {
    if (
      !scope.userId?.trim() ||
      !scope.sessionId?.trim() ||
      !SOURCES.includes(scope.source) ||
      !CATEGORIES.includes(category)
    ) {
      throw new VaultError('PLACEHOLDER_FORMAT_INVALID');
    }

    let index: number;
    try {
      index = this.#db.transaction(() => this.#nextIndex(scope, category)).immediate();
    } catch (error) {
      if (error instanceof VaultError) {
        this.#logger.warn({ code: error.code, category }, 'placeholder index reservation rejected');
        throw error;
      }
      this.#logger.error(
        { code: 'PLACEHOLDER_STORAGE_FAILED', err: error, category },
        'placeholder index reservation failed; transaction rolled back',
      );
      throw new VaultError('PLACEHOLDER_STORAGE_FAILED', { cause: error });
    }

    const placeholderName = `<${PLACEHOLDER_PREFIX[category]}${index}>`;
    this.#logger.info({ category, placeholderName }, 'placeholder index reserved');
    return { index, placeholderName };
  }

  /** Save a phonebook address under the next public-address name in one transaction. */
  addPhonebookAddress(scope: ResolutionScope, walletAddress: string, address: string): string {
    if (!scope.userId?.trim() || !scope.sessionId?.trim() || scope.source !== 'USER' ||
      !/^0x[0-9a-fA-F]{40}$/.test(walletAddress) || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      throw new VaultError('INVALID_MAPPING_IDENTITY');
    }
    try {
      return this.#db.transaction(() => {
        const index = this.#nextIndex(scope, 'public_address');
        const name = `<${PLACEHOLDER_PREFIX.public_address}${index}>`;
        this.#insertMapping!.run(scope.userId, scope.sessionId, walletAddress.toLowerCase(), scope.source, name, address.toLowerCase(), null);
        return name;
      }).immediate();
    } catch (cause) {
      throw new VaultError('PLACEHOLDER_STORAGE_FAILED', { cause });
    }
  }

  /** Atomically allocate a <Placeholder_NumberN> from the number counter and store its value. */
  saveNumberPlaceholder(scope: ResolutionScope, value: string): string {
    if (
      !this.#insertMapping ||
      !scope.userId?.trim() ||
      !scope.sessionId?.trim() ||
      !SOURCES.includes(scope.source) ||
      typeof value !== 'string' ||
      value.length === 0
    ) {
      throw new VaultError('INVALID_MAPPING_IDENTITY');
    }
    try {
      const placeholderName = this.#db.transaction(() => {
        const index = this.#nextIndex(scope, 'number');
        const name = `<${PLACEHOLDER_PREFIX.number}${index}>`;
        this.#insertMapping!.run(scope.userId, scope.sessionId, null, scope.source, name, value, null);
        return name;
      }).immediate();
      this.#logger.info({ category: 'number', placeholderName }, 'number placeholder committed');
      return placeholderName;
    } catch (error) {
      if (error instanceof VaultError) throw error;
      throw new VaultError('PLACEHOLDER_STORAGE_FAILED', { cause: error });
    }
  }

  /** Idempotently import pre-allocated USER number placeholders and keep counters consistent. */
  importPlaceholders(
    rows: readonly { userId: string; sessionId: string; placeholder: string; value: string }[],
  ): number {
    if (rows.length === 0) return 0;
    if (this.#db.readonly) throw new VaultError('PLACEHOLDER_STORAGE_FAILED');
    const insert = this.#db.prepare(
      `INSERT OR IGNORE INTO ${PLACEHOLDER_TABLE}
       (user_id, session_id, wallet_address, source, placeholder, value)
       VALUES (?, ?, NULL, 'USER', ?, ?)`,
    );
    const bumpCounter = this.#db.prepare(
      `INSERT INTO ${COUNTER_TABLE} (user_id, session_id, tag, next_index)
       VALUES (?, ?, 'number', ?)
       ON CONFLICT(user_id, session_id, tag) DO UPDATE SET next_index = MAX(next_index, excluded.next_index)`,
    );
    try {
      return this.#db.transaction(() => {
        let inserted = 0;
        for (const row of rows) {
          const match = /^<Placeholder_Number([1-9]\d*)>$/.exec(row.placeholder);
          if (!match || !row.userId.trim() || !row.sessionId.trim() || row.value.length === 0) {
            throw new VaultError('INVALID_MAPPING_IDENTITY');
          }
          inserted += insert.run(row.userId, row.sessionId, row.placeholder, row.value).changes;
          bumpCounter.run(row.userId, row.sessionId, Number(match[1]) + 1);
        }
        return inserted;
      }).immediate();
    } catch (error) {
      if (error instanceof VaultError) throw error;
      throw new VaultError('PLACEHOLDER_STORAGE_FAILED', { cause: error });
    }
  }

  #validateIdentities(identities: readonly MappingIdentity[]): void {
    const seen = new Set<string>();
    const scopes = new Set<string>();
    for (const i of identities) {
      if (
        ![i.userId, i.sessionId, i.promptId].every((v) => typeof v === 'string' && v.trim().length > 0) ||
        typeof i.normalizedValue !== 'string' ||
        (i.walletAddress != null && !/^0x[0-9a-fA-F]{40}$/.test(i.walletAddress)) ||
        !SOURCES.includes(i.source) ||
        !CATEGORIES.includes(i.category)
      ) {
        throw new VaultError('INVALID_MAPPING_IDENTITY');
      }
      const key = JSON.stringify([i.userId, i.sessionId, i.promptId, i.source, i.category, i.normalizedValue, i.walletAddress?.toLowerCase()]);
      if (seen.has(key)) throw new VaultError('DUPLICATE_MAPPING_IDENTITY');
      seen.add(key);
      scopes.add(JSON.stringify([i.userId, i.sessionId, i.promptId, i.source, i.walletAddress?.toLowerCase()]));
    }
    if (scopes.size !== 1) throw new VaultError('MAPPING_SCOPE_MISMATCH');
  }

  // ---------------------------------------------------------------- queries

  /** Remove one chat's mappings and allocation counters. Safe to retry. */
  deleteChatMappings(userId: string, sessionId: string): void {
    this.#db.transaction(() => {
      this.#db.prepare(`DELETE FROM ${PLACEHOLDER_TABLE} WHERE user_id = ? AND session_id = ?`).run(userId, sessionId);
      this.#db.prepare(`DELETE FROM ${COUNTER_TABLE} WHERE user_id = ? AND session_id = ?`).run(userId, sessionId);
    }).immediate();
  }

  listMappings(filter: MappingFilter): MappingRow[] {
    const { clause, params } = whereClause({
      user_id: filter.userId, session_id: filter.sessionId,
      wallet_address: filter.walletAddress?.toLowerCase(),
    });
    return this.#query(
      `SELECT rowid AS id, user_id, session_id, wallet_address, source, placeholder, value, display_value
       FROM ${PLACEHOLDER_TABLE} ${clause} ORDER BY rowid LIMIT ?`,
      [...params, filter.limit],
    ).map(toMappingRow);
  }

  /** Firewall mappings of one user/session/source, looked up by placeholder name (<Placeholder_Public_address1>). */
  findMappingsByName(scope: ResolutionScope, names: readonly string[]): MappingRow[] {
    const unique = [...new Set(names)];
    if (unique.length === 0) return [];
    if (unique.length > 512) throw new VaultError('VAULT_QUERY_FAILED');
    return this.#query(
      `SELECT rowid AS id, user_id, session_id, wallet_address, source, placeholder, value, display_value
       FROM ${PLACEHOLDER_TABLE}
       WHERE user_id=? AND session_id=? AND source=?
         AND placeholder IN (${unique.map(() => '?').join(',')}) ORDER BY rowid`,
      [scope.userId, scope.sessionId, scope.source, ...unique],
    ).map(toMappingRow);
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

function toMappingRow(raw: Record<string, unknown>): MappingRow {
  const name = String(raw['placeholder']);
  return {
    table: PLACEHOLDER_TABLE,
    id: Number(raw['id']),
    user_id: String(raw['user_id']),
    session_id: String(raw['session_id']),
    wallet_address: raw['wallet_address'] === null ? null : String(raw['wallet_address']),
    source: raw['source'] === 'EXTERNAL' ? 'EXTERNAL' : 'USER',
    placeholder_name: name,
    placeholder_value: String(raw['value']),
    display_value: raw['display_value'] == null ? null : String(raw['display_value']),
    tag: /^<Resolved[1-9]\d*>$/.test(name)
      ? (/^0x[0-9a-fA-F]{40}$/.test(String(raw['value'])) ? 'public_address' : 'number')
      : categoryForPlaceholder(name),
  };
}
