// Chat ownership, startup recovery, and migration 15 on a real (temporary, encrypted) app DB.
//
// Run on its own:  node --import tsx --test test/unit/chat/chat-sessions.test.ts

import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import { assertChatOwner, createChatSession, listChatSessions, recoverInterruptedRuns } from '../../../src/chat/chat-sessions.js';
import { APP_MIGRATIONS, closeDatabase, execute, initDatabase, query, queryOne } from '../../../src/db/index.js';
import { toErrorResponse } from '../../../src/http/errors.js';
import { StaticKeyProvider, tempDir, testConfig } from '../../helpers.js';

const ALICE = '0xa11ce00000000000000000000000000000000001';
const BOB = '0xb0b0000000000000000000000000000000000002';

function openDb(t: Parameters<typeof tempDir>[0], migrations = APP_MIGRATIONS, dir = tempDir(t)) {
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, keyProvider: new StaticKeyProvider(), migrations });
  return { config, dir };
}

afterEach(() => closeDatabase());

test('chats are owned: only the creator passes assertChatOwner', (t) => {
  openDb(t);
  const chat = createChatSession(ALICE);
  assert.match(chat, /^[0-9a-f-]{36}$/);
  assert.doesNotThrow(() => assertChatOwner(chat, ALICE));
  for (const [id, user] of [[chat, BOB], ['00000000-0000-4000-8000-000000000000', ALICE]] as const) {
    assert.throws(() => assertChatOwner(id, user), (e) => toErrorResponse(e).code === 'CHAT_NOT_FOUND');
  }
});

test("listChatSessions: only the user's chats, newest first, with first message and count", (t) => {
  openDb(t);
  const older = createChatSession(ALICE, 100);
  const newer = createChatSession(ALICE, 200);
  createChatSession(BOB, 300);
  execute("INSERT INTO agent_messages (session_id, role, content, created_at) VALUES (?, 'user', 'first <Placeholder_Number1>', 1), (?, 'assistant', 'reply', 2), (?, 'user', 'second', 3)", [older, older, older]);
  const rows = listChatSessions(ALICE, 10);
  assert.deepEqual(rows.map((r) => [r.id, r.firstMessage, r.messageCount]), [[newer, null, 0], [older, 'first <Placeholder_Number1>', 3]]);
  assert.equal(listChatSessions(ALICE, 1).length, 1);
});

test('CLI-created sessions (user_id NULL) are not reachable over the WebSocket', (t) => {
  openDb(t);
  execute("INSERT INTO agent_sessions (id, created_at, updated_at) VALUES ('cli-session', 1, 1)");
  assert.throws(() => assertChatOwner('cli-session', ALICE), (e) => toErrorResponse(e).code === 'CHAT_NOT_FOUND');
});

test('startup recovery: running runs become failed:interrupted; waiting and finished runs are untouched', (t) => {
  openDb(t);
  const chat = createChatSession(ALICE);
  const insertRun = (id: string, status: string) =>
    execute('INSERT INTO agent_runs (id, session_id, user_message, status, started_at) VALUES (?, ?, ?, ?, 1)', [id, chat, 'q', status]);
  insertRun('r-running', 'running');
  insertRun('r-waiting', 'waiting');
  insertRun('r-done', 'completed');
  execute("INSERT INTO agent_steps (run_id, step_id, position, task, depends_on_json, expected_output, status, output, error, started_at, finished_at) VALUES ('r-running','s1',0,'t','[]','x','pending',NULL,NULL,NULL,NULL)");

  assert.equal(recoverInterruptedRuns(5), 1);
  const rows = query<{ id: string; status: string; error: string | null }>('SELECT id, status, error FROM agent_runs ORDER BY id');
  assert.deepEqual(rows, [
    { id: 'r-done', status: 'completed', error: null },
    { id: 'r-running', status: 'failed', error: 'interrupted' },
    { id: 'r-waiting', status: 'waiting', error: null },
  ]);
  assert.equal(queryOne<{ status: string }>("SELECT status FROM agent_steps WHERE run_id = 'r-running'")!.status, 'skipped');
  assert.equal(recoverInterruptedRuns(), 0); // idempotent
});

test('migration 22 on a populated DB: existing rows kept, new columns NULL, firewall verdict checked', (t) => {
  const dir = tempDir(t);
  openDb(t, APP_MIGRATIONS.filter((m) => m.version < 22), dir);
  execute("INSERT INTO agent_sessions (id, created_at, updated_at) VALUES ('old', 1, 1)");
  execute("INSERT INTO agent_runs (id, session_id, user_message, status, started_at) VALUES ('r1', 'old', 'q', 'completed', 1)");
  closeDatabase();

  openDb(t, APP_MIGRATIONS, dir);
  assert.ok(queryOne("SELECT 1 FROM schema_migrations WHERE version = 22 AND name = 'agent_chat_ownership'"));
  assert.deepEqual(queryOne('SELECT user_id FROM agent_sessions WHERE id = ?', ['old']), { user_id: null });
  assert.deepEqual(queryOne("SELECT firewall_verdict, firewall_trace_id FROM agent_runs WHERE id = 'r1'"), {
    firewall_verdict: null, firewall_trace_id: null,
  });
  execute("UPDATE agent_runs SET firewall_verdict = 'SUSPICIOUS', firewall_trace_id = 't' WHERE id = 'r1'");
  // BLOCK never reaches the agent, so it can never be stored on a run.
  assert.throws(() => execute("UPDATE agent_runs SET firewall_verdict = 'BLOCK' WHERE id = 'r1'"), /CHECK/);
});

test('a chat that only used Smart Contract Mode is listed with its title, count and latest activity', async (t) => {
  openDb(t);
  const { appendFlowMessage } = await import('../../../src/contracts/chat_flow_store.js');
  const contractChat = createChatSession(ALICE, 100);
  const normal = createChatSession(ALICE, 200);
  appendFlowMessage(ALICE, contractChat, 'user', 'analyze my token', 500);
  appendFlowMessage(ALICE, contractChat, 'assistant', 'Analysis...', 501);
  appendFlowMessage(BOB, contractChat, 'user', 'not counted', 502); // another user's rows never count or bump
  const rows = listChatSessions(ALICE, 10);
  assert.deepEqual(rows.map((r) => [r.id, r.firstMessage, r.messageCount]), [[contractChat, 'analyze my token', 2], [normal, null, 0]]);
  assert.equal(rows[0]!.updatedAt, 501);
});
