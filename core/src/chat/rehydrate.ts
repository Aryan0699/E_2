// rehydrate.ts
// The agent and its database only ever hold sanitized text ("send to <Placeholder_Public_address1>").
// Just before text goes to the chat owner's socket, put the real values back, using the
// mappings the firewall (and the resolve step) stored for THIS user and chat. Nothing else
// calls this: logs, the DB and the model keep the placeholders.

import type { MappingFilter, MappingRow, ResolutionFilter, ResolutionRow } from '../repositories/vault/index.js';

/** The two vault reads this needs; VaultRepository satisfies it. */
export interface PlaceholderSource {
  listMappings(filter: MappingFilter): MappingRow[];
  listResolutions(filter: ResolutionFilter): ResolutionRow[];
}

export interface RehydrateScope {
  readonly userId: string;
  readonly chatSessionId: string;
}

/** Upper bound on rows read per call; a chat would need thousands of entities to reach it. */
const MAX_ROWS = 10_000;
/**
 * Firewall placeholders (<Placeholder_Eth_name1>), resolve-step references (<Resolved1>) and
 * reference_calculator results (<Placeholder_Number7>): one schema, one pattern.
 */
const PLACEHOLDER = /<[A-Za-z_]+[1-9]\d*>/g;

/**
 * Results reference_calculator saved for one chat (calculator_references in app.db). Their names are
 * number placeholders taken from the vault's counter, so they never collide with firewall placeholders.
 */
export interface CalcResultSource {
  listCalcResults(scope: RehydrateScope): { name: string; value: number }[];
}

/** Display form of a calculator result: rounds float noise (0.1 + 0.2 → 0.3), no exponent for normal sizes. */
export function formatCalcValue(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Number(value.toPrecision(12)));
}

/**
 * Returns a function that rehydrates text for one chat. Build it once per reply (it reads
 * the vault once) and apply it to every string of that reply. `calc`, when given, also turns
 * calculator results (<Placeholder_NumberN> in calculator_references) back into their numbers.
 */
export function createRehydrator(
  vault: PlaceholderSource,
  scope: RehydrateScope,
  calc?: CalcResultSource,
): (text: string) => string {
  const values = new Map<string, string>();
  const filter = { userId: scope.userId, sessionId: scope.chatSessionId, limit: MAX_ROWS };
  // Chat prompts come from the user, so only USER-source mappings apply.
  for (const row of vault.listMappings(filter)) {
    if (row.source === 'USER') values.set(row.placeholder_name, row.placeholder_value);
  }
  for (const row of vault.listResolutions(filter)) {
    if (row.source === 'USER') values.set(row.resolved_placeholder, row.resolved_value);
  }
  // Calculator results share the placeholder namespace (unique via the vault counter): same map.
  for (const row of calc?.listCalcResults(scope) ?? []) {
    if (!values.has(row.name)) values.set(row.name, formatCalcValue(Number(row.value)));
  }
  if (values.size === 0) return (text) => text;
  // Unknown placeholders (e.g. ones the model invented) stay as they are.
  return (text) => text.replace(PLACEHOLDER, (name) => values.get(name) ?? name);
}
