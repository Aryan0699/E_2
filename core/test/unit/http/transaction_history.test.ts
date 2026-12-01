import { encodeFunctionData, erc20Abi } from 'viem';
import { listRecordedApprovals } from '../../../src/repositories/transaction-history.repository.js';
// Transaction-history feature: the repository against a real encrypted SQLite database,
// and GET /chat/transactions over real HTTP.
//
// Run on its own:  node --import tsx --test test/unit/http/transaction_history.test.ts

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import express from 'express';

import { AuthError, type Auth, type Session } from '../../../src/auth.js';
import { loadConfig, setConfig } from '../../../src/config/env.js';
import { closeDatabase, execute, initDatabase } from '../../../src/db/index.js';
import { errorHandler, notFound } from '../../../src/http/middleware/error-handler.js';
import { requestId } from '../../../src/http/middleware/request-id.js';
import { transactionHistoryRoutes } from '../../../src/http/routes/transaction_history.routes.js';
import { createLogger } from '../../../src/logger/logger.js';
import { transactionHistoryRepository } from '../../../src/repositories/transaction-history.repository.js';
import { StaticKeyProvider } from '../../helpers.js';

const C = { dim: '\x1b[2m', cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', reset: '\x1b[0m' };
const show = (line: string) => console.log(`    ${line}`);
const colourFor = (status: number) => (status < 300 ? C.green : status < 500 ? C.yellow : C.red);

// ─── Encrypted test database ─────────────────────────────────────────────────

let dir: string;

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tx-history-')));
  const config = loadConfig({
    LOG_LEVEL: 'fatal',
    APP_DB_PATH: path.join(dir, 'app.db'),
    VAULT_DB_PATH: path.join(dir, 'vault.db'),
    FIREWALL_AUTO_DOWNLOAD_MODEL: 'false',
  });
  setConfig(config);
  initDatabase({ config, logger: createLogger(config.log, { fd: 2 }), keyProvider: new StaticKeyProvider() });
});

after(() => {
  closeDatabase();
  setConfig(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const table of ['execution_trxn_reference', 'trxn_status', 'simulation_results']) execute(`DELETE FROM ${table}`);
});

// ─── Seed data ───────────────────────────────────────────────────────────────

const T0 = 1_763_400_000_000;
let seq = 0;

/** One ticket with `steps` sent transactions. Returns its id. */
function seedTicket(userId: string, sessionId: string, createdAt: number, steps = 1): string {
  seq += 1;
  const id = `ticket-${seq}`;
  const finalJson = JSON.stringify({
    handoff: {
      chainId: 1,
      account: { type: 'eoa', address: '0x0000000000000000000000000000000000000001' },
      plan: [],
      simulation: { simulatedAtBlock: '100' },
    },
  });
  execute(
    `INSERT INTO simulation_results (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at)
     VALUES (?, ?, ?, ?, 'succeeded', '0xhash', '{}', ?, ?)`,
    [id, userId, sessionId, `req-${seq}`, finalJson, createdAt],
  );
  for (let s = 1; s <= steps; s += 1) {
    const trxnId = `${id}-s${s}`;
    execute(
      `INSERT INTO trxn_status (id, chain_id, to_address, value, data, status, tx_hash, block_number, nonce, created_at, updated_at)
       VALUES (?, 1, '0x0000000000000000000000000000000000000002', '0', '0x', 'confirmed', ?, '100', ?, ?, ?)`,
      [trxnId, `0x${String(seq * 10 + s).padStart(64, '0')}`, s, createdAt, createdAt],
    );
    execute(
      `INSERT INTO execution_trxn_reference (execution_id, trxn_id, step_index, user_id, session_id, execution_status, step_count, executed_steps, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?)`,
      [id, trxnId, s, userId, sessionId, steps, steps, createdAt, createdAt, createdAt + 60_000],
    );
  }
  return id;
}

const list = (input: { userId: string; sessionId?: string; timestamp?: number; limit?: number }) =>
  transactionHistoryRepository.listForUser({ limit: 50, ...input });

// ─── Repository ──────────────────────────────────────────────────────────────

describe('transactionHistoryRepository.listForUser', () => {
  test('returns only the caller’s transactions, newest first, with their steps in order', () => {
    const older = seedTicket('alice', 'chat-a', T0, 2);
    const newer = seedTicket('alice', 'chat-b', T0 + 1000);
    seedTicket('bob', 'chat-a', T0 + 2000);

    const items = list({ userId: 'alice' });
    show(`${C.cyan}alice${C.reset} → ${items.map((t) => t.ticketId).join(', ')}`);

    assert.deepEqual(items.map((t) => t.ticketId), [newer, older]);
    assert.deepEqual(items[1]!.steps.map((s) => s.stepIndex), [1, 2]);
    assert.equal(items[0]!.steps.length, 1);
    assert.deepEqual(items[0]!.account, { type: 'eoa', address: '0x0000000000000000000000000000000000000001' });
  });

  test('sessionId filter', () => {
    const a = seedTicket('alice', 'chat-a', T0);
    seedTicket('alice', 'chat-b', T0);
    assert.deepEqual(list({ userId: 'alice', sessionId: 'chat-a' }).map((t) => t.ticketId), [a]);
  });

  test('exact timestamp filter', () => {
    seedTicket('alice', 'chat-a', T0);
    const hit = seedTicket('alice', 'chat-a', T0 + 5);
    assert.deepEqual(list({ userId: 'alice', timestamp: T0 + 5 }).map((t) => t.ticketId), [hit]);
    assert.deepEqual(list({ userId: 'alice', timestamp: T0 + 6 }), []);
  });

  test('filters combine with AND', () => {
    seedTicket('alice', 'chat-a', T0);
    const hit = seedTicket('alice', 'chat-b', T0);
    seedTicket('alice', 'chat-b', T0 + 1);
    assert.deepEqual(list({ userId: 'alice', sessionId: 'chat-b', timestamp: T0 }).map((t) => t.ticketId), [hit]);
  });

  test('limit keeps the newest', () => {
    seedTicket('alice', 'chat-a', T0);
    const mid = seedTicket('alice', 'chat-a', T0 + 1);
    const top = seedTicket('alice', 'chat-a', T0 + 2);
    assert.deepEqual(list({ userId: 'alice', limit: 2 }).map((t) => t.ticketId), [top, mid]);
  });

  test("bob filtering on alice's session id sees nothing", () => {
    seedTicket('alice', 'chat-a', T0);
    assert.deepEqual(list({ userId: 'bob', sessionId: 'chat-a' }), []);
  });

  test('a ticket with no sent transaction yet has an empty steps list', () => {
    seedTicket('alice', 'chat-a', T0);
    execute(`UPDATE trxn_status SET tx_hash = NULL WHERE id IN (SELECT trxn_id FROM execution_trxn_reference WHERE user_id = 'alice')`);
    assert.deepEqual(list({ userId: 'alice' })[0]!.steps, []);
  });

  test('returns transfer assets from stored steps without treating token approvals as transfers', () => {
    const ticket = seedTicket('alice', 'chat-a', T0, 3);
    const usdc = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const weth = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
    const recipient = '0x0000000000000000000000000000000000000002';
    const transfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient, 1_000_000n] });
    const approval = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [recipient, 1n] });
    execute("UPDATE trxn_status SET to_address = ?, data = ? WHERE id = ?", [usdc, transfer, `${ticket}-s1`]);
    execute("UPDATE trxn_status SET value = '1', tx_hash = NULL, status = 'prepared' WHERE id = ?", [`${ticket}-s2`]);
    execute("UPDATE trxn_status SET to_address = ?, data = ? WHERE id = ?", [weth, approval, `${ticket}-s3`]);

    const [row] = list({ userId: 'alice' });
    assert.deepEqual(row?.assets, ['USDC', 'ETH']);
    assert.deepEqual(row?.steps.map((step) => step.stepIndex), [1, 3]);
  });
});

// ─── Route over real HTTP ────────────────────────────────────────────────────

const TOKENS: Record<string, Session> = { 'tok-alice': session('alice'), 'tok-bob': session('bob') };

function session(userId: string): Session {
  return {
    authSessionId: `login-${userId}`, userId, address: '0x0000000000000000000000000000000000000001',
    accountType: 'eoa', chainId: 1, actor: 'user', expiresAt: Date.now() + 3_600_000,
  } as Session;
}

const fakeAuth = {
  authenticate(token: string): Session {
    const found = TOKENS[token];
    if (!found) throw new AuthError('TOKEN_INVALID');
    return found;
  },
} as unknown as Auth;

describe('GET /chat/transactions', () => {
  let server: Server;
  let base: string;

  before(async () => {
    const app = express();
    app.use(requestId());
    app.use(express.json({ limit: '32kb' }));
    app.use('/chat/transactions', transactionHistoryRoutes({ auth: fakeAuth, transactions: transactionHistoryRepository }));
    app.use(notFound());
    app.use(errorHandler(createLogger({ level: 'fatal', pretty: false, fd: 2 })));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function get(query: string, who?: 'alice' | 'bob') {
    const res = await fetch(`${base}/chat/transactions${query}`, {
      headers: who ? { Authorization: `Bearer tok-${who}` } : {},
    });
    const json = await res.json();
    const summary = json.transactions ? `${json.transactions.length} transaction(s)` : JSON.stringify(json.code);
    show(
      `${C.dim}→${C.reset} GET /chat/transactions${query.padEnd(36)} ${C.dim}[${who ?? 'no login'}]${C.reset}` +
        `  ${C.dim}←${C.reset} ${colourFor(res.status)}${res.status}${C.reset} ${summary}`,
    );
    return { status: res.status, json };
  }

  test('no login → 401', async () => {
    assert.equal((await get('')).status, 401);
  });

  test('approval listing is authenticated, scopes its wallet to the session, and needs no RPC when empty', async () => {
    assert.equal((await get('/approvals')).status, 401);
    const result = await get('/approvals', 'alice');
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { approvals: [], account: session('alice').address, chainId: 1 });
    assert.equal((await get('/approvals?userId=bob', 'alice')).status, 400);
  });

  test('all, then filtered by session, timestamp and limit', async () => {
    seedTicket('alice', 'chat-a', T0);
    seedTicket('alice', 'chat-b', T0 + 1);
    seedTicket('bob', 'chat-a', T0);

    assert.equal((await get('', 'alice')).json.transactions.length, 2);
    assert.equal((await get('?sessionId=chat-a', 'alice')).json.transactions.length, 1);
    assert.equal((await get(`?timestamp=${T0 + 1}`, 'alice')).json.transactions[0].sessionId, 'chat-b');
    assert.equal((await get('?limit=1', 'alice')).json.transactions.length, 1);
    assert.equal((await get('', 'bob')).json.transactions.length, 1);
  });

  test('?userId=... is rejected; the user id only comes from the login', async () => {
    seedTicket('alice', 'chat-a', T0);
    const res = await get('?userId=alice', 'bob');
    assert.equal(res.status, 400);
  });

  test('bad input → 400', async () => {
    for (const q of ['?sessionId=bad!id', '?timestamp=abc', '?timestamp=-1', '?timestamp=1.5', '?limit=0', '?limit=201']) {
      const res = await get(q, 'alice');
      assert.equal(res.status, 400, q);
      assert.equal(res.json.code, 'VALIDATION_FAILED', q);
    }
  });
});

test('approval candidates are deduplicated and scoped to confirmed steps, owner, wallet and chain', () => {
  const owner = '0x0000000000000000000000000000000000000001';
  const token = '0x0000000000000000000000000000000000000002';
  const spender = '0x0000000000000000000000000000000000000003';
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, 42n] });
  const add = (userId: string) => {
    const id = seedTicket(userId, 'chat-approval', T0);
    execute('UPDATE simulation_results SET final_json = ? WHERE id = ?', [
      JSON.stringify({ handoff: { chainId: 1, account: { type: 'eoa', address: owner },
        transactionRequests: [{ stepIndex: 1, to: token, value: '0', data }] } }), id,
    ]);
    return id;
  };
  add('alice');
  add('alice');
  add('bob');
  const pending = add('alice');
  execute("UPDATE trxn_status SET status = 'submitted' WHERE id = ?", [pending + '-s1']);
  // A pending approval with a different spender must not appear.
  execute("UPDATE simulation_results SET final_json = replace(final_json, ?, ?) WHERE id = ?", [
    spender.slice(2), '0000000000000000000000000000000000000004', pending,
  ]);
  assert.deepEqual(listRecordedApprovals('alice', owner, 1), [{ token, spender }]);
  assert.deepEqual(listRecordedApprovals('alice', spender, 1), []);
  assert.deepEqual(listRecordedApprovals('alice', owner, 11155111), []);
  assert.deepEqual(listRecordedApprovals('mallory', owner, 1), []);
});
