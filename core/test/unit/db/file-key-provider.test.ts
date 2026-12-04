import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FileKeyProvider, keyProviderFor, keyringAccountForPath } from '../../../src/connectors/sqlcipher/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'db-keys-'));

test('creates a 0600 key once, then returns the same key; never creates when not allowed', () => {
  const dir = path.join(tmp(), 'keys');
  const account = keyringAccountForPath('/data/app.db');
  assert.throws(() => new FileKeyProvider(dir, account).getOrCreateKey({ allowCreate: false }), { code: 'VAULT_KEY_MISSING' });
  const first = new FileKeyProvider(dir, account).getOrCreateKey({ allowCreate: true });
  assert.equal(first.length, 32);
  const again = new FileKeyProvider(dir, account).getOrCreateKey({ allowCreate: false });
  assert.deepEqual(again, first);
  const file = path.join(dir, `${account}.key`);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o077, 0);
  }
  // Each database file gets its own key.
  const other = keyProviderFor({ backend: 'file', keyringService: 'x', keyDir: dir }, '/data/vault.db').getOrCreateKey({ allowCreate: true });
  assert.notDeepEqual(other, first);
});

test('refuses a key file readable by others and a malformed key', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX permissions');
  const dir = tmp();
  fs.chmodSync(dir, 0o700);
  const account = keyringAccountForPath('/data/app.db');
  fs.writeFileSync(path.join(dir, `${account}.key`), 'ab'.repeat(32), { mode: 0o644 });
  assert.throws(() => new FileKeyProvider(dir, account).getOrCreateKey({ allowCreate: false }), { code: 'KEYRING_ACCESS_FAILED' });
  fs.chmodSync(path.join(dir, `${account}.key`), 0o600);
  fs.writeFileSync(path.join(dir, `${account}.key`), 'not hex');
  assert.throws(() => new FileKeyProvider(dir, account).getOrCreateKey({ allowCreate: false }), { code: 'INVALID_VAULT_KEY' });
});
