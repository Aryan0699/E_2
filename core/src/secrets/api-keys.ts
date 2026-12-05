// api-keys.ts
// Per-user API keys for the model provider, Etherscan, CoinGecko and Pinecone, entered in Settings → API keys.
//
// Envelope encryption (the same scheme as the Autopay executor key):
//   master key (KEK)  32 random bytes in the OS credential store (or a 0600 secret file), own keyring entry
//   row key           HKDF(KEK, "api-keys/v1") → AES-256-GCM per value, fresh IV
//   AAD               "api-keys|v1|<userId>|<kind>": a ciphertext copied to another user or kind fails to open
// The database (itself SQLCipher-encrypted) holds only ciphertext plus a 4-character hint. A plaintext key exists
// only in this process, only while a request to that provider is being made. It is never logged, traced, sent to
// the model or returned to the browser.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { FileMasterKey, OsKeyringMasterKey, type MasterKeyProvider } from '../autopay/autopay.crypto.js';
import { execute, query, queryOne } from '../db/index.js';

export const API_KEY_KINDS = ['model', 'etherscan', 'coingecko', 'pinecone'] as const;
export type ApiKeyKind = (typeof API_KEY_KINDS)[number];
export type ModelApi = 'responses' | 'chat_completions';

export interface ModelProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly defaultBaseUrl: string | null;
  readonly defaultApi: ModelApi;
  readonly supportedApis: readonly ModelApi[];
}

function loadModelProviders(): readonly ModelProviderInfo[] {
  const direct = new URL('./model-providers.json', import.meta.url);
  const fallback = new URL('../../src/secrets/model-providers.json', import.meta.url);
  return JSON.parse(readFileSync(existsSync(direct) ? direct : fallback, 'utf8')) as ModelProviderInfo[];
}

export const MODEL_PROVIDERS: readonly ModelProviderInfo[] = loadModelProviders();
const PROVIDER_BY_ID = new Map(MODEL_PROVIDERS.map((p) => [p.id, p]));

/** What a user's model key resolves to for one run. */
export interface ModelCredential {
  readonly apiKey: string;
  /** OpenAI-compatible endpoint; absent = api.openai.com. */
  readonly baseURL?: string;
  /** Model name; absent = the server's default model. */
  readonly model?: string;
  readonly api: ModelApi;
  /** The user's Pinecone key, when saved: lets custom-contract generation use the retrieval index. */
  readonly pineconeKey?: string;
}

/** Safe to show the owner: never the key itself. */
export interface ApiKeyStatus {
  readonly kind: ApiKeyKind;
  readonly configured: boolean;
  /** Last 4 characters of the key. */
  readonly hint?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly api?: ModelApi;
  readonly updatedAt?: number;
}

export class ApiKeyError extends Error {
  constructor(readonly code: 'INVALID_KEY' | 'KEY_REJECTED' | 'PROVIDER_UNREACHABLE' | 'INVALID_BASE_URL' | 'DECRYPT_FAILED' | 'KEK_UNAVAILABLE', message: string) {
    super(message);
    this.name = 'ApiKeyError';
  }
}

const VERSION = 1;
const KEYRING_ACCOUNT = 'api-keys-master-key';

interface Row {
  user_id: string;
  kind: ApiKeyKind;
  enc_version: number;
  kek_id: string;
  sealed: string;
  hint: string;
  base_url: string | null;
  model: string | null;
  completion_api: ModelApi | null;
  updated_at: number;
}

// ── crypto ──────────────────────────────────────────────────────────────────

const aadFor = (userId: string, kind: ApiKeyKind) => Buffer.from(['api-keys', `v${VERSION}`, userId, kind].join('|'), 'utf8');
const kekId = (kek: Buffer) => createHmac('sha256', kek).update('api-keys/kek-id/v1').digest('hex').slice(0, 16);

function rowKey(kek: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', kek, Buffer.alloc(0), 'api-keys/v1', 32));
}

export class ApiKeySealer {
  constructor(readonly master: MasterKeyProvider) { }

  seal(userId: string, kind: ApiKeyKind, plaintext: string): { kekId: string; sealed: string } {
    const kek = this.master.getKey();
    const key = rowKey(kek);
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      cipher.setAAD(aadFor(userId, kind));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return { kekId: kekId(kek), sealed: [iv, cipher.getAuthTag(), ciphertext].map((b) => b.toString('base64url')).join('.') };
    } finally {
      kek.fill(0);
      key.fill(0);
    }
  }

  open(userId: string, kind: ApiKeyKind, row: { kekId: string; sealed: string }): string {
    const kek = this.master.getKey();
    const key = rowKey(kek);
    try {
      if (kekId(kek) !== row.kekId) throw new ApiKeyError('DECRYPT_FAILED', 'The key was saved under a different master key.');
      const parts = row.sealed.split('.');
      if (parts.length !== 3) throw new ApiKeyError('DECRYPT_FAILED', 'Stored key is malformed.');
      const [iv, tag, ciphertext] = parts.map((p) => Buffer.from(p, 'base64url')) as [Buffer, Buffer, Buffer];
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAAD(aadFor(userId, kind));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch (cause) {
      if (cause instanceof ApiKeyError) throw cause;
      throw new ApiKeyError('DECRYPT_FAILED', 'Stored key could not be decrypted.');
    } finally {
      kek.fill(0);
      key.fill(0);
    }
  }
}

/** The API-key master key: its own entry in the same credential store (or secret file) Autopay uses. */
export function apiKeyMasterKey(options: { backend: 'os-keyring' | 'file'; keyringService: string; file?: string | undefined }): MasterKeyProvider {
  if (options.backend === 'file') {
    if (!options.file) throw new ApiKeyError('KEK_UNAVAILABLE', 'AUTOPAY_MASTER_KEY_FILE is required for the file backend.');
    return new FileMasterKey(options.file);
  }
  return new OsKeyringMasterKey(options.keyringService, KEYRING_ACCOUNT);
}

// ── validation ──────────────────────────────────────────────────────────────

const KEY_TEXT = /^[\x21-\x7e]{8,512}$/; // printable ASCII, no spaces

/**
 * A model endpoint: https anywhere, or plain http only on this machine (a local Ollama / vLLM / llama.cpp server).
 * Returns the normalised URL without a trailing slash.
 */
export function normaliseBaseUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new ApiKeyError('INVALID_BASE_URL', 'Base URL is not a valid URL.'); }
  if (url.username || url.password) throw new ApiKeyError('INVALID_BASE_URL', 'Base URL must not contain credentials.');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = host === 'localhost' || host === '::1' || /^127\./.test(host);
  // Deployment-owned opt-in: a caller cannot authorize arbitrary private-network HTTP endpoints.
  const hostAccess = process.env['MODEL_HOST_ACCESS_ENABLED'] === 'true';
  if (hostAccess && loopback) url.hostname = 'host.docker.internal';
  const dockerHost = hostAccess && host === 'host.docker.internal';
  if (url.protocol === 'http:' && !loopback && !dockerHost) throw new ApiKeyError('INVALID_BASE_URL', 'Use https, or http only for localhost (Docker host access requires MODEL_HOST_ACCESS_ENABLED=true).');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ApiKeyError('INVALID_BASE_URL', 'Base URL must be http(s).');
  if (/^169\.254\./.test(host) || host.startsWith('fe80:')) throw new ApiKeyError('INVALID_BASE_URL', 'Link-local addresses are not allowed.');
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/+$/, '');
}

export type ProviderCheck = (
  kind: ApiKeyKind,
  input: { key: string; baseUrl?: string; model?: string; api?: ModelApi; supportedApis?: readonly ModelApi[] },
) => Promise<ModelApi | void>;

const SYNTHETIC_TOOL_PARAMS = { type: 'object', properties: {}, additionalProperties: false };

async function probeFunctionCalling(
  baseUrl: string,
  key: string,
  model: string,
  candidates: readonly ModelApi[],
): Promise<ModelApi> {
  let lastStatus = 0;
  for (const candidate of candidates) {
    const isResponses = candidate === 'responses';
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/${isResponses ? 'responses' : 'chat/completions'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
        body: JSON.stringify(
          isResponses
            ? {
                model,
                instructions: 'Reply ok.',
                input: 'ok',
                max_output_tokens: 16,
                tools: [{ type: 'function', name: 'ping', description: 'Check tool support.', parameters: SYNTHETIC_TOOL_PARAMS }],
              }
            : {
                model,
                messages: [{ role: 'user', content: 'ok' }],
                max_tokens: 16,
                tools: [{ type: 'function', function: { name: 'ping', description: 'Check tool support.', parameters: SYNTHETIC_TOOL_PARAMS } }],
              },
        ),
      });
    } catch {
      throw new ApiKeyError('PROVIDER_UNREACHABLE', 'Could not reach the provider to verify tool support.');
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401 || res.status === 403) throw new ApiKeyError('KEY_REJECTED', 'The provider rejected this key.');
    if (res.ok) return candidate;
    lastStatus = res.status;
    if (res.status === 400 || res.status === 404 || res.status === 405 || res.status === 422) continue;
    throw new ApiKeyError('PROVIDER_UNREACHABLE', `The provider answered HTTP ${res.status} while checking tool support.`);
  }
  throw new ApiKeyError(
    lastStatus >= 500 ? 'PROVIDER_UNREACHABLE' : 'KEY_REJECTED',
    'This model or endpoint does not support function-calling on any compatible API protocol.',
  );
}

/** One cheap authenticated request per provider, plus a function-calling protocol check for models. */
export const checkWithProvider: ProviderCheck = async (kind, input) => {
  const timeout = AbortSignal.timeout(10_000);
  const baseUrl = input.baseUrl ?? 'https://api.openai.com/v1';
  let res: Response;
  try {
    if (kind === 'model') {
      res = await fetch(`${baseUrl}/models`, {
        headers: { authorization: `Bearer ${input.key}` }, signal: timeout, redirect: 'error',
      });
    } else if (kind === 'etherscan') {
      const url = new URL(process.env['ETHERSCAN_API_URL']?.trim() || 'https://api.etherscan.io/v2/api');
      url.search = new URLSearchParams({ chainid: '1', module: 'stats', action: 'ethprice', apikey: input.key }).toString();
      res = await fetch(url, { signal: timeout, redirect: 'error' });
    } else if (kind === 'pinecone') {
      res = await fetch('https://api.pinecone.io/indexes', {
        headers: { 'Api-Key': input.key, 'X-Pinecone-API-Version': '2025-04' }, signal: timeout, redirect: 'error',
      });
    } else {
      const demo = input.key.startsWith('CG-');
      const base = demo ? 'https://api.coingecko.com/api/v3' : 'https://pro-api.coingecko.com/api/v3';
      res = await fetch(`${base}/ping`, { headers: { [demo ? 'x-cg-demo-api-key' : 'x-cg-pro-api-key']: input.key }, signal: timeout, redirect: 'error' });
    }
  } catch {
    throw new ApiKeyError('PROVIDER_UNREACHABLE', 'Could not reach the provider to check the key.');
  }
  if (res.status === 401 || res.status === 403) throw new ApiKeyError('KEY_REJECTED', 'The provider rejected this key.');
  if (!res.ok) throw new ApiKeyError('PROVIDER_UNREACHABLE', `The provider answered HTTP ${res.status} while checking the key.`);
  if (kind === 'etherscan') {
    const body = (await res.json().catch(() => null)) as { status?: string; message?: string; result?: unknown } | null;
    if (!body || (body.status === '0' && /invalid api ?key|missing/i.test(`${body.message} ${String(body.result)}`))) {
      throw new ApiKeyError('KEY_REJECTED', 'Etherscan rejected this key.');
    }
  }
  if (kind === 'model') {
    if (input.model) {
      const body = (await res.json().catch(() => null)) as { data?: { id?: string }[] } | null;
      const ids = body?.data?.map((m) => m.id).filter(Boolean) ?? [];
      if (ids.length > 0 && !ids.includes(input.model)) {
        throw new ApiKeyError('KEY_REJECTED', `This key cannot use the model "${input.model}".`);
      }
    } else {
      await res.body?.cancel().catch(() => undefined);
    }
    const defaultApi = input.api ?? 'chat_completions';
    const candidates = [defaultApi, ...(input.supportedApis ?? []).filter((a) => a !== defaultApi)];
    return probeFunctionCalling(baseUrl, input.key, input.model ?? 'gpt-5-mini', candidates);
  }
  await res.body?.cancel().catch(() => undefined);
};

// ── store ───────────────────────────────────────────────────────────────────

export interface ApiKeyStore {
  status(userId: string): ApiKeyStatus[];
  set(userId: string, kind: ApiKeyKind, input: { key: string; baseUrl?: string | undefined; model?: string | undefined; provider?: string | undefined; api?: ModelApi | undefined }): Promise<ApiKeyStatus>;
  remove(userId: string, kind: ApiKeyKind): boolean;
  /** Server-side use only. Null when the user has not saved this kind. */
  reveal(userId: string, kind: ApiKeyKind): string | null;
  /** The user's model credential, or null to use the server's own. */
  modelCredential(userId: string): ModelCredential | null;
}

const explicitApiFor = (row: Pick<Row, 'base_url' | 'completion_api'>): ModelApi =>
  row.completion_api ?? (row.base_url ? 'chat_completions' : 'responses');

const toStatus = (kind: ApiKeyKind, row?: Row): ApiKeyStatus => row
  ? { kind, configured: true, hint: row.hint, updatedAt: row.updated_at,
    ...(row.base_url ? { baseUrl: row.base_url } : {}), ...(row.model ? { model: row.model } : {}),
    ...(kind === 'model' ? { api: explicitApiFor(row) } : {}) }
  : { kind, configured: false };

function resolveModelProvider(input: { baseUrl?: string | undefined; model?: string | undefined; provider?: string | undefined; api?: ModelApi | undefined }) {
  const rawUrl = input.baseUrl?.trim() || undefined;
  let provider: ModelProviderInfo | undefined;
  if (input.provider !== undefined) {
    provider = PROVIDER_BY_ID.get(input.provider);
    if (!provider) throw new ApiKeyError('INVALID_BASE_URL', 'Choose a supported model platform.');
  } else {
    provider = rawUrl
      ? (MODEL_PROVIDERS.find((p) => p.defaultBaseUrl && normaliseBaseUrl(rawUrl) === p.defaultBaseUrl) ?? PROVIDER_BY_ID.get('custom'))
      : PROVIDER_BY_ID.get('openai');
  }
  const resolved = provider ?? PROVIDER_BY_ID.get('custom')!;
  if (resolved.id === 'openai' && rawUrl) {
    throw new ApiKeyError('INVALID_BASE_URL', 'Use Custom for an OpenAI-compatible Base URL.');
  }
  const effectiveUrl = resolved.id === 'openai' ? undefined : (rawUrl || resolved.defaultBaseUrl || undefined);
  if (resolved.id !== 'openai' && !effectiveUrl) {
    throw new ApiKeyError('INVALID_BASE_URL', 'Enter a Base URL for this platform.');
  }
  const baseUrl = effectiveUrl ? normaliseBaseUrl(effectiveUrl) : undefined;
  const model = input.model?.trim() ? input.model.trim().slice(0, 200) : undefined;
  const azureEndpoint = baseUrl
    ? /\.(?:openai\.azure\.com|services\.ai\.azure\.com)$/.test(new URL(baseUrl).hostname)
    : false;
  const preferResponses = resolved.supportedApis.includes('responses') && (
    resolved.id === 'custom' || /^gpt-([5-9]|\d{2,})|^o[1-9]/.test(model ?? 'gpt-5-mini') || azureEndpoint
  );
  // Keep an explicit API first; automatic selection can still fall back during probing.
  const api = input.api ?? (preferResponses ? 'responses' : resolved.defaultApi);
  if (!resolved.supportedApis.includes(api)) {
    throw new ApiKeyError('INVALID_BASE_URL', `${resolved.label} does not support ${api}.`);
  }
  if (baseUrl && !model) throw new ApiKeyError('INVALID_BASE_URL', 'Enter the model name to use with a custom endpoint.');
  return { baseUrl, model, api, supportedApis: resolved.supportedApis };
}

export function createApiKeyStore(deps: { sealer: ApiKeySealer; check?: ProviderCheck; now?: () => number }): ApiKeyStore {
  const check = deps.check ?? checkWithProvider;
  const now = deps.now ?? Date.now;
  const row = (userId: string, kind: ApiKeyKind) =>
    queryOne<Row>('SELECT * FROM user_api_keys WHERE user_id = ? AND kind = ?', [userId, kind]);

  const store: ApiKeyStore = {
    status(userId) {
      const rows = new Map(query<Row>('SELECT * FROM user_api_keys WHERE user_id = ?', [userId]).map((r) => [r.kind, r]));
      return API_KEY_KINDS.map((kind) => toStatus(kind, rows.get(kind)));
    },

    async set(userId, kind, input) {
      const key = input.key.trim();
      if (!KEY_TEXT.test(key)) throw new ApiKeyError('INVALID_KEY', 'The key must be 8–512 printable characters without spaces.');
      const resolved = kind === 'model' ? resolveModelProvider(input) : { baseUrl: undefined, model: undefined, api: undefined, supportedApis: undefined };
      const verifiedApi = await check(kind, {
        key,
        ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.api ? { api: resolved.api } : {}),
        ...(resolved.supportedApis ? { supportedApis: resolved.supportedApis } : {}),
      });
      const finalApi = kind === 'model' ? (verifiedApi ?? resolved.api) : undefined;
      const { kekId: kid, sealed } = deps.sealer.seal(userId, kind, key);
      const t = now();
      execute(
        `INSERT INTO user_api_keys (user_id, kind, enc_version, kek_id, sealed, hint, base_url, model, completion_api, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, kind) DO UPDATE SET enc_version = excluded.enc_version, kek_id = excluded.kek_id,
           sealed = excluded.sealed, hint = excluded.hint, base_url = excluded.base_url, model = excluded.model,
           completion_api = excluded.completion_api, updated_at = excluded.updated_at`,
        [userId, kind, VERSION, kid, sealed, key.slice(-4), resolved.baseUrl ?? null, resolved.model ?? null, finalApi ?? null, t, t],
      );
      return toStatus(kind, row(userId, kind));
    },

    remove(userId, kind) {
      return execute('DELETE FROM user_api_keys WHERE user_id = ? AND kind = ?', [userId, kind]).changes > 0;
    },

    reveal(userId, kind) {
      const r = row(userId, kind);
      if (!r) return null;
      return deps.sealer.open(userId, kind, { kekId: r.kek_id, sealed: r.sealed });
    },

    modelCredential(userId) {
      const r = row(userId, 'model');
      if (!r) return null;
      const apiKey = deps.sealer.open(userId, 'model', { kekId: r.kek_id, sealed: r.sealed });
      let pineconeKey: string | undefined;
      try { pineconeKey = store.reveal(userId, 'pinecone') ?? undefined; } catch { pineconeKey = undefined; }
      return {
        apiKey, ...(r.base_url ? { baseURL: normaliseBaseUrl(r.base_url) } : {}), ...(r.model ? { model: r.model } : {}),
        api: explicitApiFor(r), ...(pineconeKey ? { pineconeKey } : {}),
      };
    },
  };
  return store;
}

/** Builds the store from core config (server and MCP tool server use the same master key). */
export function apiKeyStoreFromConfig(config: { autopay: { masterKeyBackend: 'os-keyring' | 'file'; keyringService: string; masterKeyFile: string | undefined } }): ApiKeyStore {
  return createApiKeyStore({
    sealer: new ApiKeySealer(apiKeyMasterKey({
      backend: config.autopay.masterKeyBackend,
      keyringService: config.autopay.keyringService,
      file: config.autopay.masterKeyFile,
    })),
  });
}
