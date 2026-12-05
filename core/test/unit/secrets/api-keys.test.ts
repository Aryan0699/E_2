import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { closeDatabase, execute, initDatabase, queryOne } from '../../../src/db/index.js';
import { StaticMasterKey } from '../../../src/autopay/index.js';
import { ApiKeyError, ApiKeySealer, createApiKeyStore, normaliseBaseUrl, type ProviderCheck } from '../../../src/secrets/api-keys.js';
import { createFreeTier } from '../../../src/secrets/free-tier.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { REDACT_PATHS } from '../../../src/logger/logger.js';

const KEY = 'sk-test-0123456789abcdef';
let dir: string;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-keys-'));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});
after(() => { closeDatabase(); fs.rmSync(dir, { recursive: true, force: true }); });

const sealer = new ApiKeySealer(new StaticMasterKey(randomBytes(32)));
const accept: ProviderCheck = async () => { };

test('a saved key is stored sealed, shown only as a 4-character hint, and opens for its owner', async () => {
  const store = createApiKeyStore({ sealer, check: accept });
  const status = await store.set('alice', 'etherscan', { key: KEY });
  assert.deepEqual({ configured: status.configured, hint: status.hint }, { configured: true, hint: 'cdef' });
  assert.ok(!JSON.stringify(store.status('alice')).includes(KEY), 'status never contains the key');
  const row = queryOne<{ sealed: string }>("SELECT sealed FROM user_api_keys WHERE user_id = 'alice' AND kind = 'etherscan'");
  assert.ok(row && !row.sealed.includes(KEY), 'database holds ciphertext only');
  assert.equal(store.reveal('alice', 'etherscan'), KEY);
  assert.equal(store.reveal('bob', 'etherscan'), null);
});

test('a ciphertext copied to another user or kind does not open', async () => {
  const store = createApiKeyStore({ sealer, check: accept });
  await store.set('alice', 'coingecko', { key: KEY });
  execute(`INSERT INTO user_api_keys (user_id, kind, enc_version, kek_id, sealed, hint, created_at, updated_at)
           SELECT 'mallory', kind, enc_version, kek_id, sealed, hint, created_at, updated_at FROM user_api_keys
           WHERE user_id = 'alice' AND kind = 'coingecko'`);
  assert.throws(() => store.reveal('mallory', 'coingecko'), (e) => e instanceof ApiKeyError && e.code === 'DECRYPT_FAILED');
});

test('a key the provider refuses is not saved; remove deletes it', async () => {
  const reject: ProviderCheck = async () => { throw new ApiKeyError('KEY_REJECTED', 'nope'); };
  await assert.rejects(createApiKeyStore({ sealer, check: reject }).set('carol', 'model', { key: KEY }), { code: 'KEY_REJECTED' });
  const store = createApiKeyStore({ sealer, check: accept });
  assert.equal(store.status('carol').find((k) => k.kind === 'model')?.configured, false);
  await store.set('carol', 'model', { key: KEY, provider: 'ollama', baseUrl: 'http://localhost:11434/v1/', model: 'llama3.1' });
  assert.deepEqual(store.modelCredential('carol'), { apiKey: KEY, baseURL: 'http://localhost:11434/v1', model: 'llama3.1', api: 'chat_completions' });
  assert.equal(store.remove('carol', 'model'), true);
  assert.equal(store.modelCredential('carol'), null);
});

test('provider registry resolves default Base URL and validates supported completion APIs', async () => {
  const store = createApiKeyStore({ sealer, check: accept });
  const groq = await store.set('groq-user', 'model', { key: KEY, provider: 'groq', model: 'llama-3.3-70b-versatile' });
  assert.equal(groq.baseUrl, 'https://api.groq.com/openai/v1');
  assert.equal(groq.api, 'chat_completions');
  await assert.rejects(
    store.set('groq-bad', 'model', { key: KEY, provider: 'groq', model: 'llama-3.3-70b-versatile', api: 'responses' }),
    { code: 'INVALID_BASE_URL' },
  );
  const status = await store.set('responses-user', 'model', { key: KEY, baseUrl: 'https://example.com/v1', model: 'gpt-6-luna', provider: 'custom', api: 'responses' });
  assert.equal(status.api, 'responses');
  assert.equal(store.modelCredential('responses-user')?.api, 'responses');
});

test('model endpoints: https anywhere, plain http only on this machine; a custom endpoint needs a model name', async () => {
  assert.equal(normaliseBaseUrl('https://api.groq.com/openai/v1/'), 'https://api.groq.com/openai/v1');
  assert.equal(normaliseBaseUrl('http://127.0.0.1:8000/v1'), 'http://127.0.0.1:8000/v1');
  for (const bad of ['http://10.0.0.5/v1', 'https://169.254.169.254/', 'file:///etc/passwd', 'https://u:p@host/v1', 'nope']) {
    assert.throws(() => normaliseBaseUrl(bad), { code: 'INVALID_BASE_URL' }, bad);
  }
  await assert.rejects(createApiKeyStore({ sealer, check: accept }).set('dave', 'model', { key: KEY, baseUrl: 'https://api.groq.com/openai/v1' }),
    { code: 'INVALID_BASE_URL' });
  await assert.rejects(createApiKeyStore({ sealer, check: accept }).set('dave', 'etherscan', { key: 'has space here' }), { code: 'INVALID_KEY' });
});

test('Docker host model access is opt-in and does not enable arbitrary private HTTP endpoints', (t) => {
  const old = process.env.MODEL_HOST_ACCESS_ENABLED;
  t.after(() => { if (old === undefined) delete process.env.MODEL_HOST_ACCESS_ENABLED; else process.env.MODEL_HOST_ACCESS_ENABLED = old; });
  delete process.env.MODEL_HOST_ACCESS_ENABLED;
  assert.throws(() => normaliseBaseUrl('http://host.docker.internal:11434/v1'), { code: 'INVALID_BASE_URL' });
  process.env.MODEL_HOST_ACCESS_ENABLED = 'true';
  for (const host of ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal']) {
    assert.equal(normaliseBaseUrl(`http://${host}:11434/v1`), 'http://host.docker.internal:11434/v1');
  }
  for (const host of ['10.0.0.5', '169.254.169.254', 'host.docker.internal.attacker.example']) {
    assert.throws(() => normaliseBaseUrl(`http://${host}/v1`), { code: 'INVALID_BASE_URL' });
  }
});

test('free tier: unlimited when unset, counts today\'s model tokens, never applies to users with their own key', () => {
  const now = Date.UTC(2026, 11, 3, 12);
  const insert = (userId: string, tokens: number, at: number) => execute(
    "INSERT INTO agent_telemetry (user_id, chat_session_id, turn_id, type, component, data_json, created_at) VALUES (?, 'c', 't', 'model_usage', 'builder', ?, ?)",
    [userId, JSON.stringify({ model: 'm', inputTokens: tokens, outputTokens: 0 }), at]);
  insert('erin', 600, now - 1000);
  insert('erin', 500, now - 86_400_000); // yesterday: not counted
  const ownKey = new Set(['frank']);
  const tier = (daily: number | null) => createFreeTier({ dailyTokens: daily, hasOwnModelKey: (u) => ownKey.has(u), now: () => now });
  assert.equal(tier(null).exhausted('erin'), false);
  assert.equal(tier(1000).usedToday('erin'), 600);
  assert.equal(tier(1000).exhausted('erin'), false);
  assert.equal(tier(600).exhausted('erin'), true);
  assert.equal(tier(0).exhausted('erin'), true, '0 = bring your own key');
  assert.equal(tier(0).exhausted('frank'), false);
});

test('the logger redacts apiKey and authorization fields', () => {
  let out = '';
  const sink = new Writable({ write(chunk, _enc, cb) { out += chunk.toString(); cb(); } });
  const log = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, sink);
  log.info({ apiKey: KEY, request: { authorization: `Bearer ${KEY}` } }, 'x');
  assert.ok(!out.includes(KEY));
});

test('checkWithProvider probes function-calling, falls back to alternative protocol, and fails when none work', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });

  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    const target = String(url);
    calls.push(target);
    if (target.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-6-luna' }] });
    if (target.endsWith('/chat/completions')) return new Response('{"error":{"message":"Function tools not supported"}}', { status: 400 });
    if (target.endsWith('/responses')) return Response.json({ id: 'resp_1', output: [] });
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const store = createApiKeyStore({ sealer });
  const saved = await store.set('probe-fallback', 'model', { key: KEY, provider: 'custom', baseUrl: 'https://example.com/v1', model: 'gpt-6-luna' });
  assert.equal(saved.api, 'responses');
  assert.equal(store.modelCredential('probe-fallback')?.api, 'responses');
  assert.deepEqual(calls, ['https://example.com/v1/models', 'https://example.com/v1/responses']);

  // An explicitly requested protocol still takes precedence over automatic ordering.
  calls.length = 0;
  await store.set('probe-explicit', 'model', { key: KEY, provider: 'custom', baseUrl: 'https://example.com/v1', model: 'gpt-6-luna', api: 'chat_completions' });
  assert.deepEqual(calls, ['https://example.com/v1/models', 'https://example.com/v1/chat/completions', 'https://example.com/v1/responses']);

  globalThis.fetch = (async (url: string | URL | Request) => {
    const target = String(url);
    if (target.endsWith('/models')) return Response.json({ data: [{ id: 'bad-model' }] });
    return new Response('{"error":{"message":"Unsupported"}}', { status: 400 });
  }) as typeof fetch;

  await assert.rejects(
    store.set('probe-fail', 'model', { key: KEY, provider: 'custom', baseUrl: 'https://example.com/v1', model: 'bad-model' }),
    { code: 'KEY_REJECTED' },
  );
});

test('automatic protocol selection prefers Responses only when supported and appropriate', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    const target = String(url);
    calls.push(target);
    return target.endsWith('/models') ? Response.json({ data: [] }) : Response.json({});
  }) as typeof fetch;

  const store = createApiKeyStore({ sealer });
  const cases = [
    { provider: 'openai', model: 'gpt-5-mini', api: 'responses' },
    { provider: 'xai', model: 'gpt-10', api: 'responses' },
    { provider: 'xai', model: 'o3-mini', api: 'responses' },
    { provider: 'xai', model: 'grok-4', api: 'chat_completions' },
    { provider: 'custom', baseUrl: 'https://example.com/v1', model: 'llama3.1', api: 'responses' },
    { provider: 'xai', baseUrl: 'https://demo.openai.azure.com/openai/v1', model: 'deployment', api: 'responses' },
    { provider: 'xai', baseUrl: 'https://demo.services.ai.azure.com/openai/v1', model: 'deployment', api: 'responses' },
    { provider: 'groq', model: 'gpt-5-mini', api: 'chat_completions' },
    { provider: 'ollama', model: 'llama3.1', api: 'chat_completions' },
  ] as const;
  for (const [index, { api, ...input }] of cases.entries()) {
    calls.length = 0;
    const user = `automatic-protocol-${index}`;
    const status = await store.set(user, 'model', { key: KEY, ...input });
    assert.equal(status.api, api, JSON.stringify(input));
    assert.equal(store.modelCredential(user)?.api, api);
    assert.equal(calls.length, 2);
    assert.ok(calls[1]?.endsWith(api === 'responses' ? '/responses' : '/chat/completions'));
  }
});

test('Responses-first custom endpoints fall back to Chat Completions and persist the working API', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const store = createApiKeyStore({ sealer });
  for (const status of [400, 404, 405, 422]) {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      const target = String(url);
      calls.push(target);
      if (target.endsWith('/models')) return Response.json({ data: [] });
      if (target.endsWith('/responses')) return new Response('', { status });
      return Response.json({});
    }) as typeof fetch;
    const user = `responses-fallback-${status}`;
    const saved = await store.set(user, 'model', { key: KEY, baseUrl: 'https://example.com/v1', model: 'llama3.1' });
    assert.equal(saved.api, 'chat_completions');
    assert.equal(store.modelCredential(user)?.api, 'chat_completions');
    assert.deepEqual(calls, ['https://example.com/v1/models', 'https://example.com/v1/responses', 'https://example.com/v1/chat/completions']);
  }
});

test('a Pinecone key is a kind of its own and rides along with the model credential (for contract jobs)', async () => {
  const store = createApiKeyStore({ sealer, check: accept });
  const user = 'pinecone-user';
  await store.set(user, 'pinecone', { key: 'pcsk_abcdefgh1234' });
  assert.equal(store.status(user).find((k) => k.kind === 'pinecone')?.configured, true);
  assert.equal(store.modelCredential(user), null, 'no model key: no credential (the job could not run anyway)');
  await store.set(user, 'model', { key: 'sk-test-12345678' });
  assert.equal(store.modelCredential(user)?.pineconeKey, 'pcsk_abcdefgh1234');
  store.remove(user, 'pinecone');
  assert.equal(store.modelCredential(user)?.pineconeKey, undefined);
});
