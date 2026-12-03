// The chat route over a real WebSocket: real ws server, dispatcher and chat handlers, a real
// `ws` client. Only Auth, the firewall, the vault and the agent runtime are stubs.
//
// Run on its own:  node --import tsx --test test/unit/http/ws-chat.test.ts

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import WebSocket from 'ws';

import { AuthError, type Auth, type Session } from '../../../src/auth.js';
import type { ChatAgentRuntime, ChatHost } from '../../../src/chat/agent-runtime.js';
import { ChatService } from '../../../src/chat/chat.service.js';
import { HttpError } from '../../../src/http/errors.js';
import { RunRegistry } from '../../../src/http/services/cancel_prompt.registry.js';
import { chatHandlers } from '../../../src/http/ws/handlers/chat.handlers.js';
import { SessionSockets } from '../../../src/http/ws/session-sockets.js';
import { attachWebSocket, type WebSocketHandle } from '../../../src/http/ws/ws-server.js';
import { createLogger } from '../../../src/logger/logger.js';

const ALICE = '0xa11ce00000000000000000000000000000000001';
const session = (userId: string, authSessionId: string): Session => ({
  authSessionId, userId, address: userId as `0x${string}`, accountType: 'eoa', chainId: 1, actor: 'user', expiresAt: Date.now() + 3_600_000,
});
const TOKENS: Record<string, Session> = { 'tok-alice': session(ALICE, 'login-a') };
const fakeAuth = {
  authenticate(token: string): Session {
    const found = TOKENS[token];
    if (!found) throw new AuthError('TOKEN_INVALID');
    return found;
  },
} as unknown as Auth;

const owners = new Map<string, string>();
let nextChat = 0;
const receivedHosts = new Map<string, ChatHost>();
const selected: string[] = [];
let vaultState: 'none' | 'paused' | 'active' = 'active';
const AUTOPAY_REF = 'ab'.repeat(32);

const runtime: ChatAgentRuntime = {
  async handle(text, host, { onEvent }) {
    receivedHosts.set(text, host);
    onEvent({ type: 'planning' });
    onEvent({ type: 'planned', steps: 1 });
    return { status: 'completed', runId: 'run-1', text: `echo: ${text}` };
  },
  cancelWaiting: async () => null,
  history: () => [],
  close: async () => undefined,
};

type Msg = { type: string; replyTo?: string; [k: string]: unknown };

/** Opens a socket and collects every message it receives. */
async function connect(url: string): Promise<{ ws: WebSocket; inbox: Msg[]; closed: Promise<number> }> {
  const ws = new WebSocket(url);
  const inbox: Msg[] = [];
  ws.on('message', (data) => inbox.push(JSON.parse(String(data)) as Msg));
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
  return { ws, inbox, closed };
}

/** Waits until a message matching `pred` arrives (or fails after 2 s). */
async function waitFor(inbox: Msg[], pred: (m: Msg) => boolean): Promise<Msg> {
  for (let i = 0; i < 200; i++) {
    const found = inbox.find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out; inbox: ${JSON.stringify(inbox)}`);
}

describe('chat over /ws', () => {
  let server: Server;
  let handle: WebSocketHandle;
  let url: string;

  before(async () => {
    const logger = createLogger({ level: 'fatal', pretty: false, fd: 2 });
    const chat = new ChatService({
      runtime,
      firewall: {
        run: async (input) => ({
          traceId: 't', promptId: input.promptId!, sessionId: input.sessionId, userId: input.userId, source: 'USER',
          status: 'SUCCESS', verdict: 'ALLOW', blocked: false, requiresReview: false, risk: 'LOW', flags: [], reasonCode: 'OK',
          blockReason: null, blockingStage: null, injectionScore: 0, sanitizedPrompt: input.prompt, placeholders: [], durationMs: 1, seedWordCount: 0,
        }),
      },
      firewallReady: () => true,
      runs: new RunRegistry(),
      vault: { listMappings: () => [] },
      sessions: {
        create(userId) {
          const id = `00000000-0000-4000-8000-${String(++nextChat).padStart(12, '0')}`;
          owners.set(id, userId);
          return id;
        },
        assertOwner(id, userId) {
          if (owners.get(id) !== userId) throw new HttpError(404, 'CHAT_NOT_FOUND');
        },
        list: (userId) => [...owners].filter(([, o]) => o === userId).map(([id]) => ({ id, firstMessage: null, messageCount: 0, createdAt: 1, updatedAt: 1 })),
      },
      logger,
      limits: { maxTextChars: 50, runTimeoutMs: 5_000, maxRunsPerUser: 2, maxPendingFirewall: 8 },
    });
    server = createServer();
    handle = attachWebSocket(server, {
      auth: fakeAuth, sockets: new SessionSockets(), logger, allowedOrigins: [], maxPayload: 64 * 1024,
      handlers: chatHandlers(chat, { maxTextChars: 50 }, { selectVault(userId, chainId) {
        selected.push(userId);
        return vaultState === 'none' || chainId !== 1 ? undefined
          : { id: AUTOPAY_REF, status: 'active', paused: vaultState === 'paused', ownerAddress: userId.toLowerCase() };
      } }),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
  });

  after(async () => {
    await handle.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('auth → chat.create → chat.send streams accepted, status and the answer', async () => {
    const { ws, inbox } = await connect(url);
    ws.send(JSON.stringify({ id: 'a1', type: 'auth', payload: { token: 'tok-alice' } }));
    await waitFor(inbox, (m) => m.type === 'auth.ok');

    ws.send(JSON.stringify({ id: 'c1', type: 'chat.create', payload: {} }));
    const created = await waitFor(inbox, (m) => m.type === 'chat.created');
    assert.equal(created.replyTo, 'c1');

    ws.send(JSON.stringify({ id: 's1', type: 'chat.send', payload: { chatSessionId: created['chatSessionId'], text: 'hello' } }));
    const answer = await waitFor(inbox, (m) => m.type === 'chat.answer');
    const forSend = inbox.filter((m) => m.replyTo === 's1').map((m) => (m.type === 'chat.status' ? `status:${(m['event'] as { type: string }).type}` : m.type));
    assert.deepEqual(forSend, ['chat.accepted', 'status:firewall', 'status:planning', 'status:planned', 'chat.answer']);
    assert.equal(answer['text'], 'echo: hello');
    assert.equal(answer['status'], 'completed');

    ws.send(JSON.stringify({ id: 'l1', type: 'chat.list', payload: {} }));
    const list = await waitFor(inbox, (m) => m.type === 'chat.list.result');
    assert.ok((list['chats'] as { chatSessionId: string }[]).some((c) => c.chatSessionId === created['chatSessionId']));
    ws.close();
  });

  test('workflow subscriptions enforce ownership and push later updates without a chat.send request', async () => {
    const { ws, inbox } = await connect(url);
    const workflow = { workflowId: 'root', status: 'awaiting_execution', updatedAt: 1, subtasks: [], ticketIds: ['t1'], simulationIds: [], executionMode: 'wallet' as const };
    let push: (() => void) | undefined; let stopped = 0;
    runtime.workflow = () => workflow;
    runtime.subscribeWorkflow = (_scope, cb) => { push = () => cb(workflow); return () => { stopped++; }; };
    try {
      ws.send(JSON.stringify({ id: 'a', type: 'auth', payload: { token: 'tok-alice' } }));
      await waitFor(inbox, (m) => m.type === 'auth.ok');
      ws.send(JSON.stringify({ id: 'create', type: 'chat.create', payload: {} }));
      const created = await waitFor(inbox, (m) => m.type === 'chat.created');
      const chatSessionId = created['chatSessionId'];
      ws.send(JSON.stringify({ id: 'sub', type: 'chat.workflow.subscribe', payload: { chatSessionId } }));
      const snapshot = await waitFor(inbox, (m) => m.replyTo === 'sub');
      assert.equal(snapshot.type, 'chat.workflow.update');
      push!();
      await waitFor(inbox, (m) => m.type === 'chat.workflow.update' && m.replyTo === undefined);
      ws.send(JSON.stringify({ id: 'foreign', type: 'chat.workflow.subscribe', payload: { chatSessionId: '00000000-0000-4000-8000-999999999999' } }));
      const foreign = await waitFor(inbox, (m) => m.replyTo === 'foreign');
      assert.equal(foreign['code'], 'CHAT_NOT_FOUND');
      ws.send(JSON.stringify({ id: 'stop', type: 'chat.workflow.unsubscribe', payload: { chatSessionId } }));
      await waitFor(inbox, (m) => m.replyTo === 'stop'); assert.equal(stopped, 1);
    } finally { delete runtime.workflow; delete runtime.subscribeWorkflow; ws.close(); }
  });

  test('bad payloads are rejected by the schema: VALIDATION_FAILED', async () => {
    const { ws, inbox } = await connect(url);
    ws.send(JSON.stringify({ id: 'a1', type: 'auth', payload: { token: 'tok-alice' } }));
    await waitFor(inbox, (m) => m.type === 'auth.ok');
    for (const [id, payload] of [
      ['b1', { chatSessionId: 'not-a-uuid', text: 'hi' }],
      ['b2', { chatSessionId: '00000000-0000-4000-8000-000000000001', text: 'x'.repeat(51) }], // over the limit
      ['b3', { chatSessionId: '00000000-0000-4000-8000-000000000001', text: 'hi', userId: '0xevil' }], // no extra keys
    ] as const) {
      ws.send(JSON.stringify({ id, type: 'chat.send', payload }));
      const err = await waitFor(inbox, (m) => m.replyTo === id);
      assert.equal(err.type, 'error');
      assert.equal(err['code'], 'VALIDATION_FAILED');
    }
    ws.close();
  });

  test('Autopay is opt-in per message and binds only the user\'s active vault reference', async () => {
    const { ws, inbox } = await connect(url);
    ws.send(JSON.stringify({ id: 'a', type: 'auth', payload: { token: 'tok-alice' } }));
    await waitFor(inbox, (m) => m.type === 'auth.ok');
    ws.send(JSON.stringify({ id: 'c', type: 'chat.create', payload: {} }));
    const created = await waitFor(inbox, (m) => m.type === 'chat.created');
    const send = (id: string, extra: Record<string, unknown>) => ws.send(JSON.stringify({ id, type: 'chat.send', payload: {
      chatSessionId: created['chatSessionId'], text: id, ...extra,
    } }));

    const before = selected.length;
    send('manual', {});
    await waitFor(inbox, (m) => m.type === 'chat.answer' && m.replyTo === 'manual');
    assert.equal(selected.length, before, 'no vault lookup without the per-message Autopay option');
    assert.equal(receivedHosts.get('manual')?.executionMode, undefined);
    assert.equal(receivedHosts.get('manual')?.walletAddress, ALICE);

    vaultState = 'none';
    send('not-set-up', { executionMode: 'autopay' });
    assert.equal((await waitFor(inbox, (m) => m.replyTo === 'not-set-up'))['code'], 'AUTOPAY_NOT_SET_UP');
    vaultState = 'paused';
    send('paused', { executionMode: 'autopay' });
    assert.equal((await waitFor(inbox, (m) => m.replyTo === 'paused'))['code'], 'AUTOPAY_PAUSED');
    send('old-token-field', { executionMode: 'autopay', autopaySessionId: `aps_${'a'.repeat(43)}` });
    assert.ok((await waitFor(inbox, (m) => m.replyTo === 'old-token-field'))['code'], 'the v1 secret token field is no longer accepted');

    vaultState = 'active';
    send('explicit-autopay', { executionMode: 'autopay' });
    await waitFor(inbox, (m) => m.type === 'chat.answer' && m.replyTo === 'explicit-autopay');
    const host = receivedHosts.get('explicit-autopay')!;
    assert.equal(host.executionMode, 'autopay');
    assert.equal(host.autopaySessionRef, AUTOPAY_REF);
    assert.equal(host.walletAddress, ALICE, 'authentication retains the UI wallet');
    ws.close();
  });

  test("another user's chat id → CHAT_NOT_FOUND", async () => {
    owners.set('99999999-9999-4999-8999-999999999999', '0xb0b0000000000000000000000000000000000002');
    const { ws, inbox } = await connect(url);
    ws.send(JSON.stringify({ id: 'a1', type: 'auth', payload: { token: 'tok-alice' } }));
    await waitFor(inbox, (m) => m.type === 'auth.ok');
    ws.send(JSON.stringify({ id: 'x1', type: 'chat.send', payload: { chatSessionId: '99999999-9999-4999-8999-999999999999', text: 'hi' } }));
    const err = await waitFor(inbox, (m) => m.replyTo === 'x1');
    assert.deepEqual([err.type, err['code']], ['error', 'CHAT_NOT_FOUND']);
    ws.close();
  });

  test('chat.send before auth → NOT_AUTHENTICATED and the socket is closed with 4401', async () => {
    const { ws, inbox, closed } = await connect(url);
    ws.send(JSON.stringify({ id: 'n1', type: 'chat.send', payload: { chatSessionId: '00000000-0000-4000-8000-000000000001', text: 'hi' } }));
    assert.equal(await closed, 4401);
    assert.equal(inbox[0]?.['code'], 'NOT_AUTHENTICATED');
  });
});
