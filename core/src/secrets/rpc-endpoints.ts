// URLs may contain provider credentials. They stay in SQLCipher and never enter model inputs or responses.
import { execute, queryOne } from '../db/index.js';
import { currentCallHost } from '../mcp/host_context.js';
import { normaliseBaseUrl } from './api-keys.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const rpcUser = new AsyncLocalStorage<string>();
export function withRpcUser<T>(userId: string, run: () => T): T { return rpcUser.run(userId, run); }

export function normaliseRpcUrl(raw: string): string {
  const checked = new URL(normaliseBaseUrl(raw));
  const url = new URL(raw.trim());
  // Preserve path/query credentials exactly while applying the deployment's optional host mapping.
  url.hostname = checked.hostname;
  url.hash = '';
  return url.toString();
}

export function rpcConfigured(userId: string, chainId: number): boolean {
  return !!queryOne('SELECT 1 FROM user_rpc_endpoints WHERE user_id = ? AND chain_id = ?', [userId, chainId]);
}

export function userRpcUrl(chainId: number, fallback: string | undefined, userId = currentCallHost()?.userId ?? rpcUser.getStore()): string | undefined {
  if (!userId) return fallback;
  const row = queryOne<{ url: string }>('SELECT url FROM user_rpc_endpoints WHERE user_id = ? AND chain_id = ?', [userId, chainId]);
  return row ? normaliseRpcUrl(row.url) : fallback;
}

export function saveRpcUrl(userId: string, chainId: number, url: string): void {
  execute(`INSERT INTO user_rpc_endpoints (user_id, chain_id, url, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, chain_id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at`,
  [userId, chainId, url, Date.now()]);
}

export function removeRpcUrl(userId: string, chainId: number): void {
  execute('DELETE FROM user_rpc_endpoints WHERE user_id = ? AND chain_id = ?', [userId, chainId]);
}
