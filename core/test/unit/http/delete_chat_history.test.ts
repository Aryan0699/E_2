// Delete-chat-history feature: the repository against a real encrypted SQLite database,
// and DELETE /chat/sessions/:sessionId over real HTTP.
//
// Each HTTP call prints one line, and each test prints what was in the tables before
// and after, e.g.
//
//   → DELETE /chat/sessions/chat-a?transactions=true  [alice]  ← 200 {...}
//     rows: messages 4→0  runs 2→0  steps 3→0  tickets 2→0
//
// Run on its own:  node --import tsx --test test/unit/http/delete_chat_history.test.ts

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
import { closeDatabase, execute, initDatabase, queryOne } from '../../../src/db/index.js';
import { errorHandler, notFound } from '../../../src/http/middleware/error-handler.js';
import { requestId } from '../../../src/http/middleware/request-id.js';
import { deleteChatHistoryRoutes } from '../../../src/http/routes/delete_chat_history.routes.js';
import { RunRegistry } from '../../../src/http/services/cancel_prompt.registry.js';
import { createLogger } from '../../../src/logger/logger.js';
import { chatHistoryRepository } from '../../../src/repositories/chat-history.repository.js';
import { listChatSessions, renameChatSession } from '../../../src/chat/chat-sessions.js';
import { StaticKeyProvider } from '../../helpers.js';

// ─── Terminal output ─────────────────────────────────────────────────────────

const C = { dim: '\x1b[2m', cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', reset: '\x1b[0m' };
const show = (line: string) => console.log(`    ${line}`);
const colourFor = (status: number) => (status < 300 ? C.green : status < 500 ? C.yellow : C.red);

// ─── Encrypted test database ─────────────────────────────────────────────────

let dir: string;

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-history-')));
  // Not testConfig(): that needs python3, and nothing here touches the firewall.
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

const TABLES = [
  'agent_steps', 'agent_messages', 'agent_runs', 'agent_sessions',
  'execution_trxn_reference', 'trxn_status', 'simulation_results',
] as const;

beforeEach(() => {
  for (const table of TABLES) execute(`DELETE FROM ${table}`); // children first, same order as the feature
});

// ─── Seed data ───────────────────────────────────────────────────────────────

const NOW = 1_763_400_000_000;
let seq = 0;

/** A chat with `runs` runs, 2 messages and up to 2 steps per run. `owner` null = created before migration v15. */
function seedChat(sessionId: string, owner: string | null, runs = 2): void {
  execute('INSERT INTO agent_sessions (id, created_at, updated_at, user_id) VALUES (?, ?, ?, ?)', [sessionId, NOW, NOW, owner]);
  for (let r = 0; r < runs; r += 1) {
    const runId = `${sessionId}-run${r}`;
    execute(
      `INSERT INTO agent_runs (id, session_id, user_message, status, started_at) VALUES (?, ?, 'send 1 ETH', 'completed', ?)`,
      [runId, sessionId, NOW],
    );
    for (const role of ['user', 'assistant']) {
      execute('INSERT INTO agent_messages (session_id, run_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)', [
        sessionId, runId, role, `${role} text`, NOW,
      ]);
    }
    for (let s = 0; s < (r === 0 ? 2 : 1); s += 1) {
      execute(
        `INSERT INTO agent_steps (run_id, step_id, position, task, depends_on_json, expected_output, status)
         VALUES (?, ?, ?, 'task', '[]', 'out', 'success')`,
        [runId, `s${s}`, s],
      );
    }
  }
}

/** One transaction of this chat: orchestrator run + ticket + one sent step + its final result. */
function seedTransaction(sessionId: string, userId: string): string {
  seq += 1;
  const id = `ticket-${seq}`;
  const trxnId = `trx-${seq}`;
  execute(
    `INSERT INTO simulation_results (id, user_id, session_id, request_id, status, raw_json, final_json, created_at)
     VALUES (?, ?, ?, ?, 'execution_succeeded', '{}', '{}', ?)`,
    [id, userId, sessionId, `req-${seq}`, NOW],
  );
  execute(
    `INSERT INTO trxn_status (id, chain_id, to_address, value, status, tx_hash, created_at, updated_at)
     VALUES (?, 1, '0x0000000000000000000000000000000000000001', '0', 'confirmed', ?, ?, ?)`,
    [trxnId, `0x${String(seq).padStart(64, '0')}`, NOW, NOW],
  );
  execute(
    `INSERT INTO execution_trxn_reference (execution_id, trxn_id, step_index, user_id, session_id, execution_status,
       step_count, executed_steps, expires_at, created_at, updated_at)
     VALUES (?, ?, 1, ?, ?, 'succeeded', 1, 1, ?, ?, ?)`,
    [id, trxnId, userId, sessionId, NOW, NOW, NOW],
  );
  return id;
}

function count(table: (typeof TABLES)[number], where = '1 = 1', params: unknown[] = []): number {
  return queryOne<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params)!.n;
}

/** Row counts for one chat session; printed before/after so the terminal shows what happened. */
function snapshot(sessionId: string) {
  return {
    messages: count('agent_messages', 'session_id = ?', [sessionId]),
    runs: count('agent_runs', 'session_id = ?', [sessionId]),
    steps: count('agent_steps', 'run_id IN (SELECT id FROM agent_runs WHERE session_id = ?)', [sessionId]),
    tickets: count('execution_trxn_reference', 'session_id = ?', [sessionId]),
  };
}

function showChange(label: string, before: Record<string, number>, after: Record<string, number>): void {
  const parts = Object.keys(before).map((k) => `${k} ${before[k]}→${after[k]}`);
  show(`${C.dim}${label}:${C.reset} ${parts.join('  ')}`);
}

// ─── Repository ──────────────────────────────────────────────────────────────

describe('chatHistoryRepository.deleteSession', () => {
  test('vault failure leaves the owned chat available for retry', () => {
    seedChat('chat-a', 'alice');
    const input = { sessionId: 'chat-a', userId: 'alice', includeTransactions: false };
    const before = snapshot('chat-a');
    assert.throws(() => chatHistoryRepository.deleteSession(input, () => { throw new Error('vault unavailable'); }), /vault unavailable/);
    assert.deepEqual(snapshot('chat-a'), before);
    const calls: string[][] = [];
    const cleanup = (...scope: string[]) => { calls.push(scope); };
    assert.equal(chatHistoryRepository.deleteSession({ ...input, userId: 'bob' }, cleanup).kind, 'not_found');
    assert.equal(chatHistoryRepository.deleteSession(input, cleanup).kind, 'deleted');
    assert.deepEqual(calls, [['alice', 'chat-a']]);
  });
  test('a saved chat title is visible to its owner and cannot be changed by another user', () => {
    seedChat('chat-a', 'alice');
    renameChatSession('chat-a', 'alice', 'Saved title');
    assert.throws(() => renameChatSession('chat-a', 'bob', 'Different title'));
    assert.equal(listChatSessions('alice', 1)[0]?.title, 'Saved title');
  });
  test('deletes only the chat logs by default; transactions stay', () => {
    seedChat('chat-a', 'alice');
    seedTransaction('chat-a', 'alice');
    const before = snapshot('chat-a');

    const result = chatHistoryRepository.deleteSession({ sessionId: 'chat-a', userId: 'alice', includeTransactions: false });
    showChange('chat-a', before, snapshot('chat-a'));
    show(`${C.cyan}result${C.reset} ${JSON.stringify(result)}`);

    assert.deepEqual(result, { kind: 'deleted', deleted: { messages: 4, runs: 2, steps: 3, transactions: null } });
    assert.equal(count('agent_sessions', 'id = ?', ['chat-a']), 0);
    assert.equal(snapshot('chat-a').tickets, 1, 'transaction records were not asked for, so they remain');
  });

  test('with transactions: also removes tickets, sent steps, results and orchestrator runs', () => {
    seedChat('chat-a', 'alice');
    seedTransaction('chat-a', 'alice');
    seedTransaction('chat-a', 'alice');
    const before = snapshot('chat-a');

    const result = chatHistoryRepository.deleteSession({ sessionId: 'chat-a', userId: 'alice', includeTransactions: true });
    showChange('chat-a', before, snapshot('chat-a'));
    show(`${C.cyan}result${C.reset} ${JSON.stringify(result)}`);

    assert.equal(result.kind, 'deleted');
    assert.deepEqual(result.kind === 'deleted' && result.deleted.transactions, {
      tickets: 2, ticketSteps: 2, results: 0, orchestratorRuns: 2,
    });
    for (const table of TABLES) assert.equal(count(table), 0, `${table} is empty`);
  });

  test('other chats are untouched', () => {
    seedChat('chat-a', 'alice');
    seedChat('chat-b', 'alice');
    seedTransaction('chat-b', 'alice');
    chatHistoryRepository.deleteSession({ sessionId: 'chat-a', userId: 'alice', includeTransactions: true });
    const b = snapshot('chat-b');
    show(`${C.cyan}chat-b after deleting chat-a${C.reset} ${JSON.stringify(b)}`);
    assert.deepEqual(b, { messages: 4, runs: 2, steps: 3, tickets: 1 });
  });

  test("someone else's chat is not_found and nothing is deleted", () => {
    seedChat('chat-a', 'alice');
    const before = snapshot('chat-a');
    const result = chatHistoryRepository.deleteSession({ sessionId: 'chat-a', userId: 'bob', includeTransactions: true });
    showChange('bob tries chat-a', before, snapshot('chat-a'));
    assert.deepEqual(result, { kind: 'not_found' });
    assert.deepEqual(snapshot('chat-a'), before);
  });

  test('a chat with no recorded owner (created before v15) cannot be deleted', () => {
    seedChat('old-chat', null);
    const result = chatHistoryRepository.deleteSession({ sessionId: 'old-chat', userId: 'alice', includeTransactions: false });
    show(`${C.cyan}old-chat (owner NULL)${C.reset} → ${result.kind}`);
    assert.deepEqual(result, { kind: 'not_found' });
    assert.equal(count('agent_sessions', 'id = ?', ['old-chat']), 1);
  });

  test("another user's transactions in the same session id are never removed", () => {
    seedChat('chat-a', 'alice');
    seedTransaction('chat-a', 'alice');
    const bobs = seedTransaction('chat-a', 'bob');
    chatHistoryRepository.deleteSession({ sessionId: 'chat-a', userId: 'alice', includeTransactions: true });
    const left = count('execution_trxn_reference', 'execution_id = ?', [bobs]);
    show(`${C.cyan}bob's ticket in chat-a after alice deletes${C.reset} → ${left === 1 ? 'kept' : 'DELETED'}`);
    assert.equal(left, 1);
  });

  test('all-or-nothing: if any delete fails, nothing is removed', () => {
    seedChat('chat-a', 'alice');
    seedTransaction('chat-a', 'alice');
    const before = snapshot('chat-a');
    // Make the very last delete fail, after the chat rows were already deleted inside the transaction.
    execute(`CREATE TEMP TRIGGER fail_last BEFORE DELETE ON simulation_results BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    try {
      assert.throws(() =>
        chatHistoryRepository.deleteSession({ sessionId: 'chat-a', userId: 'alice', includeTransactions: true }),
      );
    } finally {
      execute('DROP TRIGGER fail_last');
    }
    showChange('after a failure at the last step', before, snapshot('chat-a'));
    assert.deepEqual(snapshot('chat-a'), before, 'everything rolled back');
    assert.equal(count('agent_sessions', 'id = ?', ['chat-a']), 1);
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

describe('DELETE /chat/sessions/:sessionId', () => {
  let server: Server;
  let base: string;
  let runs: RunRegistry;

  before(async () => {
    runs = new RunRegistry();
    // Same middleware order as src/http/app.ts, minus logging and CORS.
    const app = express();
    app.use(requestId());
    app.use(express.json({ limit: '32kb' }));
    app.use('/chat/sessions', deleteChatHistoryRoutes({ auth: fakeAuth, history: chatHistoryRepository, runs }));
    app.use(notFound());
    app.use(errorHandler(createLogger({ level: 'fatal', pretty: false, fd: 2 })));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function del(path: string, who?: 'alice' | 'bob') {
    const res = await fetch(base + path, { method: 'DELETE', headers: who ? { Authorization: `Bearer tok-${who}` } : {} });
    const json = await res.json();
    const shown = { ...json, ...(json.requestId ? { requestId: '…' } : {}) };
    show(
      `${C.dim}→${C.reset} DELETE ${path.padEnd(42)} ${C.dim}[${who ?? 'no login'}]${C.reset}` +
        `  ${C.dim}←${C.reset} ${colourFor(res.status)}${res.status}${C.reset} ${JSON.stringify(shown)}`,
    );
    return { status: res.status, json };
  }

  test('no login → 401', async () => {
    seedChat('chat-a', 'alice');
    assert.equal((await del('/chat/sessions/chat-a')).status, 401);
  });

  test('delete chat only → 200, then the same delete again → 404', async () => {
    seedChat('chat-a', 'alice');
    seedTransaction('chat-a', 'alice');
    const first = await del('/chat/sessions/chat-a', 'alice');
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, {
      sessionId: 'chat-a', includeTransactions: false,
      deleted: { messages: 4, runs: 2, steps: 3, transactions: null },
    });
    assert.equal(snapshot('chat-a').tickets, 1, 'transactions kept');
    const again = await del('/chat/sessions/chat-a', 'alice');
    assert.equal(again.status, 404);
    assert.equal(again.json.code, 'SESSION_NOT_FOUND');
  });

  test('?transactions=true → also deletes the transaction records', async () => {
    seedChat('chat-a', 'alice');
    seedTransaction('chat-a', 'alice');
    const res = await del('/chat/sessions/chat-a?transactions=true', 'alice');
    assert.equal(res.status, 200);
    assert.equal(res.json.includeTransactions, true);
    assert.deepEqual(res.json.deleted.transactions, { tickets: 1, ticketSteps: 1, results: 0, orchestratorRuns: 1 });
    assert.equal(snapshot('chat-a').tickets, 0);
  });

  test("bob deleting alice's chat → 404, the same answer as a chat that does not exist", async () => {
    seedChat('chat-a', 'alice');
    const bob = await del('/chat/sessions/chat-a?transactions=true', 'bob');
    const missing = await del('/chat/sessions/no-such-chat', 'alice');
    assert.equal(bob.status, 404);
    assert.equal(bob.json.code, missing.json.code);
    assert.equal(snapshot('chat-a').messages, 4, "alice's chat is untouched");
  });

  test('bad input → 400: invalid session id, or a transactions value other than true/false', async () => {
    seedChat('chat-a', 'alice');
    assert.equal((await del('/chat/sessions/bad!id', 'alice')).status, 400);
    const typo = await del('/chat/sessions/chat-a?transactions=yes', 'alice');
    assert.equal(typo.status, 400);
    assert.equal(typo.json.code, 'VALIDATION_FAILED');
    assert.equal(snapshot('chat-a').messages, 4, 'a rejected request deletes nothing');
  });

  test('a prompt still running in that chat → 409; once it finishes → 200', async () => {
    seedChat('chat-a', 'alice');
    const { runId } = runs.start('alice', 'chat-a');
    const busy = await del('/chat/sessions/chat-a', 'alice');
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, 'SESSION_HAS_ACTIVE_RUN');
    assert.equal(snapshot('chat-a').messages, 4);

    runs.finish(runId, 'completed');
    show(`${C.dim}(the prompt finished)${C.reset}`);
    assert.equal((await del('/chat/sessions/chat-a', 'alice')).status, 200);
  });
});
