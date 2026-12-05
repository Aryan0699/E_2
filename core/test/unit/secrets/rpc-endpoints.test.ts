import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import { normaliseRpcUrl, saveRpcUrl, removeRpcUrl, userRpcUrl, withRpcUser } from '../../../src/secrets/rpc-endpoints.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
let dir: string;
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rpc-settings-'));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});
after(() => { closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('RPC query credentials survive normalization; unsafe URLs are rejected', () => {
  assert.equal(normaliseRpcUrl('https://rpc.example/v1?api_key=synthetic'), 'https://rpc.example/v1?api_key=synthetic');
  assert.equal(normaliseRpcUrl('https://rpc.example/v1/?api_key=synthetic/'), 'https://rpc.example/v1/?api_key=synthetic/');
  for (const url of ['http://10.0.0.2/', 'https://user:pass@rpc.example/', 'https://169.254.169.254/']) assert.throws(() => normaliseRpcUrl(url));
});

test('RPC overrides are isolated by user and chain; deletion restores defaults', async () => {
  saveRpcUrl('user-a', 11155111, 'https://a.example/rpc');
  saveRpcUrl('user-b', 11155111, 'https://b.example/rpc');
  const fallback = 'https://default.example';
  const read = (user: string) => withRpcUser(user, async () => {
    await new Promise(resolve => setTimeout(resolve, 1));
    return userRpcUrl(11155111, fallback);
  });
  assert.deepEqual(await Promise.all([read('user-a'), read('user-b')]), ['https://a.example/rpc', 'https://b.example/rpc']);
  assert.equal(userRpcUrl(1, fallback, 'user-a'), fallback);
  removeRpcUrl('user-a', 11155111);
  assert.equal(await read('user-a'), fallback);
  assert.equal(await read('user-b'), 'https://b.example/rpc');
});
