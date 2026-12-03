// user-api-keys.ts
// The calling user's own provider key (Settings → API keys) for one tool call, read inside the tool server.
// The key goes straight from the encrypted store to the provider request: it never passes through the agent,
// the model or a tool result. Without a caller (CLI, tests) or a saved key, tools use the server's env key.

import { getConfig } from '../config/env.js';
import { apiKeyStoreFromConfig, type ApiKeyKind, type ApiKeyStore, type ModelCredential } from '../secrets/api-keys.js';
import { currentCallHost } from './host_context.js';

let store: ApiKeyStore | undefined;

export function userApiKey(kind: Exclude<ApiKeyKind, 'model'>): string | undefined {
  const host = currentCallHost();
  if (!host) return undefined;
  try {
    store ??= apiKeyStoreFromConfig(getConfig());
    return store.reveal(host.userId, kind) ?? undefined;
  } catch (err) {
    // Unreadable key (credential store locked, master key changed): fall back to the server key. Code only, never the key.
    process.stderr.write(`[api-keys] ${kind} key unavailable for this call (${(err as { code?: string }).code ?? 'error'}); using the server key\n`);
    return undefined;
  }
}

/** The calling user's own model credential (contract tools' LLM calls), or null for the server key. */
export function userModelCredential(): ModelCredential | null {
  const host = currentCallHost();
  if (!host) return null;
  try {
    store ??= apiKeyStoreFromConfig(getConfig());
    return store.modelCredential(host.userId);
  } catch (err) {
    process.stderr.write(`[api-keys] model key unavailable for this call (${(err as { code?: string }).code ?? 'error'}); using the server key\n`);
    return null;
  }
}

/** Test seam. */
export function setUserApiKeyStoreForTests(next: ApiKeyStore | undefined): void {
  store = next;
}
