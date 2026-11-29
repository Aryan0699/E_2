import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import type { PublicClient } from 'viem';

import { Auth, type Session } from '../../../src/auth.js';
import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import { DbSessionStore, DbUserStore } from '../../../src/users/database.js';
import { StaticKeyProvider, tempDir, testConfig } from '../../helpers.js';

afterEach(() => closeDatabase());

test('a user session remains valid after the encrypted database is closed and reopened', (t) => {
  const config = testConfig({ APP_DB_PATH: path.join(tempDir(t), 'app.db') });
  const keyProvider = new StaticKeyProvider();
  initDatabase({ config, keyProvider });

  const users = new DbUserStore();
  assert.equal(
    users.create({ userId: 'user-1', username: 'alice', passwordHash: 'not-used-by-this-test' }),
    true,
  );
  const persisted: Session = {
    authSessionId: 'session-1',
    userId: 'user-1',
    address: '0x1111111111111111111111111111111111111111',
    accountType: 'eoa',
    chainId: 31337,
    actor: 'user',
    expiresAt: Date.now() + 60_000,
  };
  new DbSessionStore().save('persistent-token', persisted);

  // Simulate a complete backend restart, including a fresh Auth and store instance.
  closeDatabase();
  initDatabase({ config, keyProvider });
  const restartedAuth = new Auth({
    domain: 'localhost:5173',
    chainIds: [31337],
    client: {} as PublicClient,
    users: new DbUserStore(),
    sessions: new DbSessionStore(),
  });

  assert.deepEqual(restartedAuth.authenticate('persistent-token', ['user']), persisted);
});
