import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { chatTrace } from '../../../src/chat/chat-trace.js';
import { RunTracer } from '../../../src/orchestrator/orchestrator.trace.js';
import type { SimulationReport } from '../../../src/simulator/index.js';
import { chatHandlers } from '../../../src/http/ws/handlers/chat.handlers.js';
import type { Connection } from '../../../src/http/ws/connection.js';
import type { Session } from '../../../src/auth.js';
import { createChatSession } from '../../../src/chat/chat-sessions.js';
import { closeDatabase, execute, initDatabase, query } from '../../../src/db/index.js';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { getDb } from '../../../src/db/database.js';
import { StaticKeyProvider, tempDir, testConfig } from '../../helpers.js';

afterEach(() => closeDatabase());

test('advanced trace is saved per turn, streamed in order, scoped to the owner, and deleted with the chat', (t) => {
  const config = testConfig({ APP_DB_PATH: path.join(tempDir(t), 'app.db') });
  initDatabase({ config, keyProvider: new StaticKeyProvider() });
  execute("INSERT INTO users (user_id, username, password_hash, created_at) VALUES ('alice', 'alice', 'hash', 1), ('bob', 'bob', 'hash', 1)");
  const chatId = createChatSession('alice');
  const turnId = '00000000-0000-4000-8000-000000000001';
  assert.equal(chatTrace.start('alice', chatId, turnId), false);
  assert.deepEqual(chatTrace.list('alice', chatId, turnId), []);
  chatTrace.setEnabled('alice', true);
  assert.equal(chatTrace.start('alice', chatId, turnId), true);
  const live: number[] = [];
  const stop = chatTrace.subscribe('alice', chatId, turnId, (event) => live.push(event.id));
  chatTrace.append('alice', chatId, turnId, { kind: 'firewall', label: 'Input firewall', status: 'success', output: 'ALLOW' });
  chatTrace.append('alice', chatId, turnId, { kind: 'reply', label: 'Request blocked', status: 'failed', output: 'Blocked.' });
  chatTrace.append('alice', chatId, turnId, { kind: 'ticket', label: 'Wallet approval requested', status: 'running', ticketId: 'ticket-1' });
  chatTrace.append('alice', chatId, turnId, { kind: 'execution', label: 'Transaction approved', status: 'running' });
  stop();
  assert.equal(live.length, 4);
  assert.deepEqual(chatTrace.list('alice', chatId, turnId).map((event) => event.kind), ['turn', 'firewall', 'reply', 'ticket', 'execution']);
  assert.deepEqual(chatTrace.list('bob', chatId, turnId), []);
  assert.equal(chatTrace.blockedReplies('alice', chatId)[0]?.content, 'Blocked.');
  assert.equal(chatTrace.ticketId('alice', chatId, turnId), 'ticket-1');
  assert.equal(chatTrace.latestExecution('alice', chatId, turnId)?.label, 'Transaction approved');
  execute('DELETE FROM agent_sessions WHERE id = ?', [chatId]);
  assert.equal(query('SELECT id FROM chat_trace_events').length, 0);
});

test('blocked history migration withholds old raw prompts without removing turn events', (t) => {
  const config = testConfig({ APP_DB_PATH: path.join(tempDir(t), 'app.db') });
  initDatabase({ config, keyProvider: new StaticKeyProvider() });
  execute("INSERT INTO users (user_id, username, password_hash, created_at) VALUES ('alice', 'alice', 'hash', 1)");
  const chatId = createChatSession('alice');
  const turnId = '00000000-0000-4000-8000-000000000044';
  execute('INSERT INTO chat_trace_events (user_id, chat_session_id, turn_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ['alice', chatId, turnId, 'reply', JSON.stringify({ kind: 'reply', label: 'Request blocked', status: 'failed', input: 'my private key is example-secret', output: 'Blocked.' }), 1]);
  APP_MIGRATIONS.find((migration) => migration.version === 48)!.up(getDb());
  assert.equal(chatTrace.blockedReplies('alice', chatId)[0]?.userMessage, '[Message withheld because it may contain sensitive information]');
  assert.equal(chatTrace.list('alice', chatId, turnId).length, 1);
  assert.equal(query<{ payload_json: string }>('SELECT payload_json FROM chat_trace_events')[0]!.payload_json.includes('example-secret'), false);
});

test('orchestrator trace reports policy stages and a successful simulation hash check', () => {
  const events: string[] = [];
  const trace = new RunTracer(undefined, Date.now, 'run-1', 'request-1', (event) => events.push(`${event.kind}:${event.label}:${event.status}`));
  trace.stage('pre_policy', 1).finish({ decision: 'deny', reasonCode: 'LIMIT_EXCEEDED' });
  trace.stage('simulate', 2).finish({ decision: 'allow' });
  assert.ok(events.some((event) => event.includes('pre policy · transaction 1:failed')));
  assert.ok(events.some((event) => event.includes('integrity:Transaction 2 intent matched simulation:success')));
});

test('simulator trace exposes execution results without transaction payloads', () => {
  const events: { kind: string; label: string; output?: string; status: string }[] = [];
  const trace = new RunTracer(undefined, Date.now, 'run-1', 'request-1', (event) => events.push(event));
  trace.sessionOpened({ stepIndex: 1, forkPid: 123, forkPort: 456, durationMs: 20 });
  trace.simulationStep({
    steps: [{ index: 1, kind: 'native_transfer', status: 'reverted', reasonCode: 'execution_reverted', gasUsed: '21000' }],
    outcome: { allSucceeded: false }, durationMs: 42,
    checks: { stateRestored: true, balanceChangesExplained: false }, notices: ['balance_changes_unexplained'],
  } as SimulationReport, 1);
  trace.sessionClosed({ durationMs: 3, decision: 'allow' });
  assert.deepEqual(events.map((event) => event.label), ['Simulator fork opened', 'Transaction 1 · native transfer', 'Simulator fork closed']);
  assert.equal(events[1]?.status, 'failed');
  assert.deepEqual(JSON.parse(events[1]!.output!), {
    status: 'reverted', reasonCode: 'execution_reverted', gasUsed: '21000', durationMs: 42,
    stateRestored: true, balanceChangesExplained: false, notices: ['balance_changes_unexplained'],
  });
  assert.ok(!JSON.stringify(events).includes('456'));
});

test('trace snapshots, local pushes and cross-process polling preserve redacted values', async (t) => {
  const config = testConfig({ APP_DB_PATH: path.join(tempDir(t), 'app.db') });
  initDatabase({ config, keyProvider: new StaticKeyProvider() });
  execute("INSERT INTO users (user_id, username, password_hash, created_at) VALUES ('alice', 'alice', 'hash', 1)");
  const chatId = createChatSession('alice');
  const turnId = '00000000-0000-4000-8000-000000000002';
  chatTrace.setEnabled('alice', true);
  chatTrace.start('alice', chatId, turnId);
  const input = 'Send <Placeholder_Number1> ETH to <Placeholder_Public_address1>';
  chatTrace.append('alice', chatId, turnId, { kind: 'model', label: 'Model input summary', status: 'running', input });
  const subscriptions = new Map<string, () => void>();
  const messages: { type: string; event?: { label: string; input?: string; output?: string }; events?: { label: string; input?: string }[] }[] = [];
  const conn = {
    hasSubscription: (key: string) => subscriptions.has(key),
    subscriptionCount: () => subscriptions.size,
    addSubscription: (key: string, stop: () => void) => { subscriptions.set(key, stop); return true; },
    removeSubscription: (key: string) => { subscriptions.get(key)?.(); return subscriptions.delete(key); },
    send: (message: { type: string; event?: { label: string } }) => messages.push(message),
    logger: { warn: () => undefined },
  } as unknown as Connection;
  const handler = chatHandlers({} as never, { maxTextChars: 100 }).find((item) => item.type === 'chat.trace.subscribe')!;
  try {
    await handler.handle({ conn, session: { userId: 'alice' } as Session,
      payload: { chatSessionId: chatId, turnId, after: 0 }, messageId: 'watch' });
    assert.equal(messages.find((message) => message.type === 'chat.trace.snapshot')?.events?.find((event) => event.label === 'Model input summary')?.input, input);
    chatTrace.append('alice', chatId, turnId, { kind: 'tool', label: 'resolve <PlaceholderContactName1>', status: 'success', output: '<Placeholder_Public_address1>' });
    assert.equal(messages.find((message) => message.event?.label === 'resolve <PlaceholderContactName1>')?.event?.output, '<Placeholder_Public_address1>');
    // A separate process writes the same table but cannot call this process's in-memory listeners.
    execute('INSERT INTO chat_trace_events (user_id, chat_session_id, turn_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['alice', chatId, turnId, 'orchestrator_stage', JSON.stringify({ kind: 'orchestrator_stage', label: 'pre policy', status: 'success', input }), Date.now()]);
    await new Promise((resolve) => setTimeout(resolve, 380));
    assert.equal(messages.find((message) => message.type === 'chat.trace' && message.event?.label === 'pre policy')?.event?.input, input);
  } finally {
    for (const stop of subscriptions.values()) stop();
  }
});
