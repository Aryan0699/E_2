import { formatCalcArg } from '../../chat/reference-gate.js';
import type { SqliteDatabase } from '../../connectors/sqlcipher/index.js';
import type { Logger } from '../../logger/logger.js';
import type { VaultRepository } from '../../repositories/vault/index.js';

const NUMBER_PLACEHOLDER = /^<Placeholder_Number[1-9]\d*>$/;
const CHUNK_SIZE = 500;

interface LegacyCalcRow {
  readonly name: string;
  readonly value: number;
  readonly user_id: string | null;
  readonly session_id: string | null;
}

/**
 * Idempotently copies scoped calculator_references rows from app.db into the
 * encrypted placeholder vault and verifies every migrated row before v30 drops
 * calculator_references. Unscoped pre-v25 rows (NULL user_id/session_id) and
 * legacy calc_* names are explicitly skipped.
 */
export function migrateCalculatorReferencesToVault(
  db: SqliteDatabase,
  vault: VaultRepository,
  logger: Logger,
): void {
  const log = logger.child({ module: 'db.migrations' });
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'calculator_references'")
    .get();
  if (!exists) return;

  const rows = db
    .prepare('SELECT name, value, user_id, session_id FROM calculator_references')
    .all() as LegacyCalcRow[];
  if (rows.length === 0) return;

  const toImport: { userId: string; sessionId: string; placeholder: string; value: string }[] = [];
  let skippedUnscoped = 0;

  for (const row of rows) {
    if (!row.user_id?.trim() || !row.session_id?.trim() || !NUMBER_PLACEHOLDER.test(row.name)) {
      skippedUnscoped += 1;
      continue;
    }
    const formatted = formatCalcArg(Number(row.value));
    if (formatted === null) {
      skippedUnscoped += 1;
      continue;
    }
    toImport.push({
      userId: row.user_id,
      sessionId: row.session_id,
      placeholder: row.name,
      value: formatted,
    });
  }

  if (skippedUnscoped > 0) {
    log.warn({ skippedUnscoped }, 'skipping unscoped or legacy calculator_references rows during vault migration');
  }
  if (toImport.length === 0) return;

  const inserted = vault.importPlaceholders(toImport);

  // Verify every migrated row is readable in the vault before allowing v30 to drop the table.
  const byScope = new Map<string, Map<string, string>>();
  for (const item of toImport) {
    const key = JSON.stringify([item.userId, item.sessionId]);
    let map = byScope.get(key);
    if (!map) {
      map = new Map();
      byScope.set(key, map);
    }
    map.set(item.placeholder, item.value);
  }

  for (const [key, expected] of byScope) {
    const [userId, sessionId] = JSON.parse(key) as [string, string];
    const names = [...expected.keys()];
    const found = new Map<string, string>();
    for (let i = 0; i < names.length; i += CHUNK_SIZE) {
      const chunk = names.slice(i, i + CHUNK_SIZE);
      for (const mapping of vault.findMappingsByName({ userId, sessionId, source: 'USER' }, chunk)) {
        found.set(mapping.placeholder_name, mapping.placeholder_value);
      }
    }
    for (const [name, value] of expected) {
      if (found.get(name) !== value) {
        throw new Error(`Calculator reference migration verification failed for ${name} in (${userId}, ${sessionId})`);
      }
    }
  }

  log.info({ total: toImport.length, inserted, skippedUnscoped }, 'migrated calculator_references to vault placeholders');
}
