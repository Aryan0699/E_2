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
/** Firewall placeholders (<Placeholder_Eth_name1>) and resolve-step references (<Resolved1>). */
const PLACEHOLDER = /<[A-Za-z_]+[1-9]\d*>/g;

/** Results reference_calculator saved for one chat (calculator_references in app.db). */
export interface CalcResultSource {
  listCalcResults(scope: RehydrateScope): { name: string; value: number }[];
}

/** reference_calculator result names: "calc_" + 16 hex characters. */
const CALC_REF = /\bcalc_[0-9a-f]{16}\b/g;

/** Display form of a calculator result: rounds float noise (0.1 + 0.2 → 0.3), no exponent for normal sizes. */
export function formatCalcValue(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Number(value.toPrecision(12)));
}

/**
 * Returns a function that rehydrates text for one chat. Build it once per reply (it reads
 * the vault once) and apply it to every string of that reply. `calc`, when given, also turns
 * calc_ result names back into their numbers.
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
  const calcValues = new Map<string, string>();
  for (const row of calc?.listCalcResults(scope) ?? []) calcValues.set(row.name, formatCalcValue(Number(row.value)));
  if (values.size === 0 && calcValues.size === 0) return (text) => text;
  // Unknown placeholders and calc_ names (e.g. ones the model invented) stay as they are.
  return (text) =>
    text
      .replace(PLACEHOLDER, (name) => values.get(name) ?? name)
      .replace(CALC_REF, (name) => calcValues.get(name) ?? name);
}
