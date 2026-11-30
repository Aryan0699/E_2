import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { createPublicClient, custom } from 'viem';
import { mainnet } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { WebSocket } from 'ws';

import { Auth } from '../../../src/auth.js';
import { closeDatabase, initDatabase, execute } from '../../../src/db/index.js';
import {
  createExecutionService,
  createInProcessExecutionEvents,
  recordPreparedRun,
  type ExecutionService,
  type Verification,
  type VerifyInput,
} from '../../../src/execution/index.js';
import type { InputFirewall } from '../../../src/firewall/index.js';
import { createApp } from '../../../src/http/app.js';
import { RunRegistry } from '../../../src/http/services/cancel_prompt.registry.js';
import { UploadStore } from '../../../src/http/services/upload-store.js';
import { MAX_TICKET_SUBSCRIPTIONS, createTicketHandlers } from '../../../src/http/ws/handlers/ticket.handlers.js';
import { CLOSE, WS_PATH } from '../../../src/http/ws/protocol.js';
import { SessionSockets } from '../../../src/http/ws/session-sockets.js';
import { attachWebSocket, type WebSocketHandle } from '../../../src/http/ws/ws-server.js';
import type { HostContext } from '../../../src/orchestrator/index.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { Harness, UNRESOLVED } from '../orchestrator/fakes.js';

const DOMAIN = 'app.example';
// EOA signatures verify offline; any RPC call here would mean something is wrong.
const client = createPublicClient({ chain: mainnet, transport: custom({ request: async () => { throw new Error('no rpc'); } }) });

/** Scripted chain: answers queued per hash; unknown hashes stay pending. */
const answers = new Map<string, Verification[]>();
const verificationGates = new Map<string, () => Promise<Verification>>();
const verifier = {
  async verify(input: VerifyInput): Promise<Verification> {
    const gate = verificationGates.get(input.txHash);
    if (gate) return gate();
    return answers.get(input.txHash)?.shift() ?? { kind: 'pending' };
  },
};

const events = createInProcessExecutionEvents();
const alice = privateKeyToAccount(generatePrivateKey());
const bob = privateKeyToAccount(generatePrivateKey());
/** Tickets belong to the signed-in account and its linked wallet. */
let ALICE: HostContext;

let dir: string;
let runtime: { readonly service: ExecutionService; readonly events: ReturnType<typeof createInProcessExecutionEvents> };
let auth: Auth;
let server: Server;
let ws: WebSocketHandle;
let url: string;

before(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-ws-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  const logger = testLogger(config);
  initDatabase({ config, logger, keyProvider: new StaticKeyProvider() });
  const { executionTicketStore } = await import('../../../src/repositories/execution-tickets/index.js');
  const service = createExecutionService({ store: executionTicketStore, verifier, events, logger: null });
  runtime = { service, events };
  auth = new Auth({ domain: DOMAIN, chainIds: [1], client });
  const { userId } = await auth.signUp('alice', 'alice-test-password');
  await auth.signUp('bob', 'bob-test-password');
  ALICE = { userId, walletId: alice.address.toLowerCase(), sessionId: 'alice-session', source: 'USER' };
  server = createServer((_req, res) => res.writeHead(404).end());
  ws = attachWebSocket(server, {
    auth,
    sockets: new SessionSockets(),
    logger,
    allowedOrigins: [],
    maxPayload: 64 * 1024,
    handlers: createTicketHandlers({ service: runtime.service, events: runtime.events }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${WS_PATH}`;
});

after(async () => {
  await ws.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function tokenFor(wallet: typeof alice): Promise<string> {
  const isAlice = wallet.address.toLowerCase() === alice.address.toLowerCase();
  const username = isAlice ? 'alice' : 'bob';
  const { loginToken } = await auth.logIn(username, `${username}-test-password`);
  const message = createSiweMessage({
    domain: DOMAIN, address: wallet.address, uri: `https://${DOMAIN}`, version: '1', chainId: 1, nonce: auth.createNonce(),
  });
  return auth.signIn(loginToken, message, await wallet.signMessage({ message }), 'eoa');
}

let counter = 0;
async function newTicket(context: HostContext = ALICE) {
  counter += 1;
  const runId = `ws-run-${counter}`;
  const run = await createOrchestrator({ ...new Harness().dependencies(), newRunId: () => runId }).prepare(UNRESOLVED, context);
  return recordPreparedRun({ run, raw: UNRESOLVED, context, ttlMs: 60_000 }).ticket!;
}

let hashCounter = 0;
function hash(): `0x${string}` {
  hashCounter += 1;
  return `0x${(0xdef000 + hashCounter).toString(16).padStart(64, '0')}`;
}

type Message = Record<string, any>;

/** A test client: every server message is queued; `next(predicate)` waits for the first match. */
async function connect(token?: string) {
  const socket = new WebSocket(url);
  const queue: Message[] = [];
  const waiters = new Set<() => void>();
  let closeCode: number | undefined;
  socket.on('message', (data) => {
    queue.push(JSON.parse(String(data)) as Message);
    for (const wake of [...waiters]) wake();
  });
  socket.on('close', (code) => {
    closeCode = code;
    for (const wake of [...waiters]) wake();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  let id = 0;
  const client = {
    socket,
    get closeCode() { return closeCode; },
    send(type: string, payload?: unknown): string {
      id += 1;
      socket.send(JSON.stringify({ id: `m${id}`, type, ...(payload === undefined ? {} : { payload }) }));
      return `m${id}`;
    },
    /** Removes and returns the first queued message that matches; undefined if the socket closes first. */
    async next(predicate: (message: Message) => boolean = () => true, timeoutMs = 3_000): Promise<Message | undefined> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const index = queue.findIndex(predicate);
        if (index >= 0) return queue.splice(index, 1)[0];
        if (closeCode !== undefined || Date.now() > deadline) return undefined;
        await new Promise<void>((resolve) => {
          const wake = () => { waiters.delete(wake); resolve(); };
          waiters.add(wake);
          setTimeout(wake, 50);
        });
      }
    },
    /** Removes and returns everything queued so far. */
    drain(): Message[] {
      return queue.splice(0);
    },
    /** True when nothing matching arrives within `ms`. */
    async quiet(predicate: (message: Message) => boolean, ms = 150): Promise<boolean> {
      return (await client.next(predicate, ms)) === undefined;
    },
    close: () => socket.close(),
  };
  if (token) {
    const authId = client.send('auth', { token });
    assert.equal((await client.next((m) => m['replyTo'] === authId))?.['type'], 'auth.ok');
  }
  return client;
}

const updateFor = (ticketId: string) => (m: Message) => m['type'] === 'ticket.update' && m['ticketId'] === ticketId;

test('subscribing needs a signed-in socket', async () => {
  const anonymous = await connect();
  const id = anonymous.send('ticket.subscribe', { ticketId: 'whatever' });
  const error = await anonymous.next((m) => m['replyTo'] === id);
  assert.equal(error?.['code'], 'NOT_AUTHENTICATED');
  await anonymous.next(() => false, 500);
  assert.equal(anonymous.closeCode, CLOSE.UNAUTHORIZED);
});

test('current state at once, a push per change, nothing after the final state, listener released', async () => {
  const ticket = await newTicket();
  const client = await connect(await tokenFor(alice));
  const subscribeId = client.send('ticket.subscribe', { ticketId: ticket.id });

  const first = await client.next(updateFor(ticket.id));
  assert.equal(first?.['replyTo'], subscribeId, 'the first update answers the subscribe');
  assert.equal(first?.['update']['ticket']['status'], 'awaiting_approval');
  assert.equal(first?.['update']['ticket']['transactionRequests'].length, ticket.stepCount);
  assert.equal(events.listenerCount(ticket.id), 1);

  assert.equal(first?.['update']['ticket']['status'], 'awaiting_approval');

  let settled: Message | undefined;
  for (let stepIndex = 1; stepIndex <= ticket.stepCount; stepIndex += 1) {
    const txHash = hash();
    answers.set(txHash, [{ kind: 'confirmed', txHash, blockNumber: `${100 + stepIndex}`, nonce: stepIndex }]);
    const claim = runtime.service.claimStep(ticket.id, { stepIndex }, ALICE);
    assert.ok(claim.ok && claim.steps.at(-1)?.attemptId);
    const attemptId = claim.steps.at(-1)!.attemptId!;
    assert.ok(runtime.service.authorizeWallet(ticket.id, { stepIndex, attemptId }, ALICE).ok);
    assert.ok(runtime.service.submitStep(ticket.id, { stepIndex, txHash, attemptId }, ALICE).ok);
    client.send('ticket.verify_step', { ticketId: ticket.id, stepIndex });
    settled = await client.next((m) => updateFor(ticket.id)(m) && m['update']['ticket']['executedSteps'] === stepIndex);
    assert.ok(settled, `step ${stepIndex} confirmed over the socket`);
  }
  // The last step's confirmation is the final state.
  assert.equal(settled?.['update']['ticket']['status'], 'succeeded');
  client.drain(); // the "submitted" pushes in between
  assert.equal(events.listenerCount(ticket.id), 0, 'stopped following after the final state');
  assert.ok(await client.quiet((message) => updateFor(ticket.id)(message) && message['replyTo'] === undefined),
    'no unsolicited pushes after the final state');
  client.close();
});

test('submitted discovery is owner-scoped and simultaneous tabs share one verification', async () => {
  const ticket = await newTicket();
  const token = await tokenFor(alice);
  const first = await connect(token);
  const second = await connect(token);
  const other = await connect(await tokenFor(bob));
  const txHash = hash();
  let checks = 0;
  let settle!: (result: Verification) => void;
  const pending = new Promise<Verification>((resolve) => { settle = resolve; });
  verificationGates.set(txHash, () => { checks++; return pending; });
  try {
    first.send('ticket.watch_submitted');
    assert.deepEqual((await first.next((m) => m.type === 'ticket.submitted'))?.steps, []);
    const claim = runtime.service.claimStep(ticket.id, { stepIndex: 1 }, ALICE);
    assert.ok(claim.ok && claim.steps[0]?.attemptId);
    const { attemptId } = claim.steps[0];
    assert.ok(runtime.service.authorizeWallet(ticket.id, { stepIndex: 1, attemptId }, ALICE).ok);
    assert.ok(runtime.service.submitStep(ticket.id, { stepIndex: 1, txHash, attemptId }, ALICE).ok);
    const expected = [{ ticketId: ticket.id, stepIndex: 1 }];
    assert.deepEqual((await first.next((m) => m.type === 'ticket.submitted' && m.steps.length > 0))?.steps, expected);
    second.send('ticket.watch_submitted');
    assert.deepEqual((await second.next((m) => m.type === 'ticket.submitted'))?.steps, expected);
    other.send('ticket.watch_submitted');
    assert.deepEqual((await other.next((m) => m.type === 'ticket.submitted'))?.steps, []);
    // A reply to the next message on each connection proves both requests reached the server.
    const verifyIds = [first, second].map((socket) => socket.send('ticket.verify_step', expected[0]));
    await Promise.all([first, second].map(async (socket) => {
      const id = socket.send('ticket.subscribe', { ticketId: ticket.id });
      assert.ok(await socket.next((m) => m.replyTo === id));
    }));
    assert.equal(checks, 1);
    settle({ kind: 'confirmed', txHash, blockNumber: '101', nonce: 1 });
    await Promise.all([first, second].map(async (socket, index) => {
      assert.equal((await socket.next((m) => m.replyTo === verifyIds[index]))?.update.ticket.executedSteps, 1);
      assert.deepEqual((await socket.next((m) => m.type === 'ticket.submitted' && m.ticketId === ticket.id && m.steps.length === 0))?.steps, []);
    }));
    assert.equal(await other.quiet((m) => m.type === 'ticket.submitted' && m.ticketId === ticket.id), true);
    assert.equal(checks, 1);
  } finally {
    settle({ kind: 'pending' });
    verificationGates.delete(txHash);
    for (const socket of [first, second, other]) socket.close();
  }
});

test("another user's ticket answers TICKET_NOT_FOUND, like a missing one", async () => {
  const ticket = await newTicket();
  const client = await connect(await tokenFor(bob));
  const id = client.send('ticket.subscribe', { ticketId: ticket.id });
  const error = await client.next((m) => m['replyTo'] === id);
  assert.equal(error?.['type'], 'error');
  assert.equal(error?.['code'], 'TICKET_NOT_FOUND');
  const missing = client.send('ticket.subscribe', { ticketId: 'no-such-ticket' });
  assert.equal((await client.next((m) => m['replyTo'] === missing))?.['code'], 'TICKET_NOT_FOUND');
  assert.equal(events.listenerCount(ticket.id), 0);
  client.close();
});

test('a transaction that is not for the ticket arrives as a notice', async () => {
  const ticket = await newTicket();
  const claim = runtime.service.claimStep(ticket.id, { stepIndex: 1 }, ALICE);
  assert.ok(claim.ok && claim.steps[0]?.attemptId);
  const { attemptId } = claim.steps[0];
  assert.ok(runtime.service.authorizeWallet(ticket.id, { stepIndex: 1, attemptId }, ALICE).ok);
  const client = await connect(await tokenFor(alice));
  client.send('ticket.subscribe', { ticketId: ticket.id });
  await client.next(updateFor(ticket.id));
  const txHash = hash();
  answers.set(txHash, [{ kind: 'not_for_ticket', reason: 'wrong_sender' }]);
  assert.ok(runtime.service.submitStep(ticket.id, { stepIndex: 1, txHash, attemptId }, ALICE).ok);
  client.send('ticket.verify_step', { ticketId: ticket.id, stepIndex: 1 });
  const notice = await client.next((m) => updateFor(ticket.id)(m) && m['update']['notice'] !== undefined);
  assert.equal(notice?.['update']['notice']['code'], 'tx_not_for_ticket');
  assert.equal(notice?.['update']['notice']['stepIndex'], 1);
  client.close();
});

test('unsubscribe stops the pushes; closing the socket releases every subscription', async () => {
  const first = await newTicket();
  const second = await newTicket();
  const client = await connect(await tokenFor(alice));
  client.send('ticket.subscribe', { ticketId: first.id });
  client.send('ticket.subscribe', { ticketId: second.id });
  await client.next(updateFor(first.id));
  await client.next(updateFor(second.id));
  const again = client.send('ticket.subscribe', { ticketId: first.id });
  assert.equal((await client.next((m) => m['replyTo'] === again))?.['type'], 'ticket.update', 'a repeat answers with the state');
  assert.equal(events.listenerCount(first.id), 1, 'still one subscription');

  const off = client.send('ticket.unsubscribe', { ticketId: first.id });
  assert.equal((await client.next((m) => m['replyTo'] === off))?.['type'], 'ticket.unsubscribed');
  assert.equal(events.listenerCount(first.id), 0);
  runtime.service.claimStep(first.id, { stepIndex: 1 }, ALICE);
  assert.ok(await client.quiet(updateFor(first.id)), 'no push after unsubscribe');

  client.close();
  for (let i = 0; i < 40 && events.listenerCount(second.id) > 0; i += 1) await new Promise((r) => setTimeout(r, 25));
  assert.equal(events.listenerCount(second.id), 0, 'closing the socket released the other subscription');
});

test(`one socket follows at most ${MAX_TICKET_SUBSCRIPTIONS} tickets`, async () => {
  const client = await connect(await tokenFor(alice));
  const tickets = [];
  for (let i = 0; i <= MAX_TICKET_SUBSCRIPTIONS; i += 1) tickets.push(await newTicket());
  for (const ticket of tickets.slice(0, MAX_TICKET_SUBSCRIPTIONS)) {
    client.send('ticket.subscribe', { ticketId: ticket.id });
    assert.ok(await client.next(updateFor(ticket.id)));
  }
  const over = client.send('ticket.subscribe', { ticketId: tickets.at(-1)!.id });
  assert.equal((await client.next((m) => m['replyTo'] === over))?.['code'], 'TOO_MANY_SUBSCRIPTIONS');
  client.close();
});

test('a bad payload is a validation error, not a crash', async () => {
  const client = await connect(await tokenFor(alice));
  const id = client.send('ticket.subscribe', { ticketId: '../../etc/passwd' });
  assert.equal((await client.next((m) => m['replyTo'] === id))?.['code'], 'VALIDATION_FAILED');
  const extra = client.send('ticket.subscribe', { ticketId: 'x', userId: 'someone-else' });
  assert.equal((await client.next((m) => m['replyTo'] === extra))?.['code'], 'VALIDATION_FAILED');
  client.close();
});

test('the API host serves the ticket routes under /execution, behind the Bearer token', async () => {
  const runs = new RunRegistry();
  const app = createApp({
    auth,
    firewall: {} as InputFirewall, // only /health uses it
    sockets: new SessionSockets(),
    uploads: new UploadStore(),
    runs,
    logger: testLogger(testConfig({})),
    allowedOrigins: ['http://localhost:5173'],
    trustProxy: false,
    siweDomain: DOMAIN,
    chainIds: [1],
    execution: { service: runtime.service },
  });
  const host = createServer(app);
  await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(host.address() as AddressInfo).port}/execution`;
  try {
    const ticket = await newTicket();
    const aliceToken = await tokenFor(alice);
    const bobToken = await tokenFor(bob);
    const get = (token?: string) =>
      fetch(`${base}/tickets/${ticket.id}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});

    assert.equal((await get()).status, 401, 'no token');
    assert.equal((await get('not-a-real-token')).status, 401, 'unknown token');
    assert.equal((await get(bobToken)).status, 404, "another wallet's ticket looks missing");
    const owned = await get(aliceToken);
    assert.equal(owned.status, 200);
    assert.equal(((await owned.json()) as Record<string, any>)['ticket']['id'], ticket.id);

    // Mounted before express.json(): the handler still gets to read the body.
    const claimed = await fetch(`${base}/tickets/${ticket.id}/steps/1/claim`, {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(claimed.status, 200);
    assert.equal(((await claimed.json()) as Record<string, any>)['ticket']['status'], 'awaiting_approval');
  } finally {
    await new Promise<void>((resolve) => host.close(() => resolve()));
  }
});

afterEach(() => { execute('DELETE FROM execution_wallet_claims'); execute('DELETE FROM execution_trxn_reference'); execute('DELETE FROM trxn_status'); });
