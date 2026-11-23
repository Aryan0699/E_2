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

/**
 * Returns a function that rehydrates text for one chat. Build it once per reply (it reads
 * the vault once) and apply it to every string of that reply.
 */
export function createRehydrator(vault: PlaceholderSource, scope: RehydrateScope): (text: string) => string {
  const values = new Map<string, string>();
  const filter = { userId: scope.userId, sessionId: scope.chatSessionId, limit: MAX_ROWS };
  // Chat prompts come from the user, so only USER-source mappings apply.
  for (const row of vault.listMappings(filter)) {
    if (row.source === 'USER') values.set(row.placeholder_name, row.placeholder_value);
  }
  for (const row of vault.listResolutions(filter)) {
    if (row.source === 'USER') values.set(row.resolved_placeholder, row.resolved_value);
  }
  if (values.size === 0) return (text) => text;
  // Unknown placeholders (e.g. one the model invented) stay as they are.
  return (text) => text.replace(PLACEHOLDER, (name) => values.get(name) ?? name);
}
