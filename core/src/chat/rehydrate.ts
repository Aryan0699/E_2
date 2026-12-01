// rehydrate.ts
// The agent and its database only ever hold sanitized text ("send to <Placeholder_Public_address1>").
// Just before text goes to the chat owner's socket, put the real values back, using the
// mappings the firewall and phonebook resolver stored for THIS user and chat. Nothing else
// calls this: logs, the DB and the model keep the placeholders.

import type { MappingFilter, MappingRow } from '../repositories/vault/index.js';

/** The two vault reads this needs; VaultRepository satisfies it. */
export interface PlaceholderSource {
  listMappings(filter: MappingFilter): MappingRow[];
}

export interface RehydrateScope {
  readonly userId: string;
  readonly chatSessionId: string;
}

/** Upper bound on rows read per call; a chat would need thousands of entities to reach it. */
const MAX_ROWS = 10_000;
/**
 * Firewall placeholders (<Placeholder_Eth_name1>), migrated references (<Resolved1>) and
 * reference_calculator results (<Placeholder_Number7>): one schema, one pattern.
 */
const PLACEHOLDER = /<[A-Za-z_]+[1-9]\d*>/g;

/**
 * Returns a function that rehydrates text for one chat. Build it once per reply (it reads
 * the vault once) and apply it to every string of that reply.
 */
export function createRehydrator(
  vault: PlaceholderSource,
  scope: RehydrateScope,
  /**
   * typedWords: put back the exact words the user typed (display_value, e.g. "Meera Kapoor") where the vault kept them,
   * instead of the normalized value ("meera kapoor"). Used where the text is the user's own request, not a reply.
   */
  options: { readonly typedWords?: boolean } = {},
): (text: string) => string {
  const values = new Map<string, string>();
  const filter = { userId: scope.userId, sessionId: scope.chatSessionId, limit: MAX_ROWS };
  // A chat can contain USER text and EXTERNAL attachment text. Their shared
  // session counter gives every placeholder a distinct name.
  for (const row of vault.listMappings(filter)) {
    values.set(row.placeholder_name, (options.typedWords && row.display_value) || row.placeholder_value);
  }
  if (values.size === 0) return (text) => text;
  // Unknown placeholders (e.g. ones the model invented) stay as they are.
  return (text) => text.replace(PLACEHOLDER, (name) => values.get(name) ?? name);
}
