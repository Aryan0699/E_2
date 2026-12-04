/**
 * The whole user-wallet path on a real local chain, the way the app drives it:
 *
 *   sign in (SIWE) → prepare() → ticket → POST approve → for each step: the wallet sends the request unchanged (as
 *   the client would, through Wagmi) → POST the hash (202 at once) → the watcher verifies it on chain → the
 *   WebSocket (ticket.subscribe) pushes the result
 *
 * The orchestrator's checks use the unit-test fakes (their behaviour is covered elsewhere); sign-in, the ticket
 * store, service, watcher, verifier, HTTP routes, WebSocket, chain and wallet are real. Runs with
 * `npm run test:execution-e2e`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { createSiweMessage } from 'viem/siwe';
import { WebSocket } from 'ws';

import { Auth } from '../../../src/auth.js';
import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import type { TransactionRequest } from '../../../src/domain/transaction-request.js';
import {
  createExecutionRequestHandler,
  createExecutionService,
  createInProcessExecutionEvents,
  createViemExecutionVerifier,
  type ExecutionEvents,
  type ExecutionService,
  recordPreparedRun,
} from '../../../src/execution/index.js';
import { createTicketHandlers, hostContextOf } from '../../../src/http/ws/handlers/ticket.handlers.js';
import { WS_PATH } from '../../../src/http/ws/protocol.js';
import { SessionSockets } from '../../../src/http/ws/session-sockets.js';
import { attachWebSocket, type WebSocketHandle } from '../../../src/http/ws/ws-server.js';
import { createOrchestrator, type HostContext } from '../../../src/orchestrator/index.js';
import { executionTicketStore } from '../../../src/repositories/execution-tickets/index.js';
import { ExecutionIntentSchema, hashExecutionIntent, type ExecutionIntent } from '../../../src/simulator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { Harness, reportFor } from '../../unit/orchestrator/fakes.js';
import { startSourceChain, type SourceChain } from '../simulator/anvil.helpers.js';

const RUN = process.env['RUN_EXECUTION_E2E'] === '1';
const options = { skip: RUN ? false : 'set RUN_EXECUTION_E2E=1 (needs anvil)' };

// Anvil's well-known development key #0 (public): stands in for the user's browser wallet.
const USER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const DOMAIN = 'app.example';
/** Tickets belong to the signed-in account and its linked wallet. */
let CONTEXT: HostContext;

let chain: SourceChain;
let dir: string;
let runtime: { readonly service: ExecutionService; readonly events: ExecutionEvents };
let auth: Auth;
let server: Server;
let ws: WebSocketHandle;
let api: string;
let wsUrl: string;
let token: string;
let reader: ReturnType<typeof createPublicClient>;

before(async () => {
  if (!RUN) return;
  chain = await startSourceChain();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-e2e-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  reader = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl), pollingInterval: 50 });
  const client = reader;
  const events = createInProcessExecutionEvents();
  const service = createExecutionService({
    store: executionTicketStore,
    events,
    verifier: createViemExecutionVerifier({
      clientFor: (chainId) => (chainId === 31337 ? client : undefined),
      confirmations: 1,
      receiptTimeoutMs: 5_000,
      pollingIntervalMs: 50,
    }),
    logger: null,
  });
  runtime = { service, events };
  // The API host's pieces, as src/http/server.ts wires them: ticket routes behind the Bearer token, live updates on /ws.
  auth = new Auth({ domain: DOMAIN, chainIds: [31337], client: createPublicClient({ transport: http(chain.rpcUrl) }) });
  const tickets = createExecutionRequestHandler({
    service: runtime.service,
    basePath: '/execution',
    authenticate: (request) => {
      const bearer = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1];
      try {
        return bearer ? hostContextOf(auth.authenticate(bearer, ['user'])) : undefined;
      } catch {
        return undefined;
      }
    },
    logger: null,
  });
  server = createServer(tickets);
  ws = attachWebSocket(server, {
    auth,
    sockets: new SessionSockets(),
    logger: testLogger(config),
    allowedOrigins: [],
    maxPayload: 64 * 1024,
    handlers: createTicketHandlers({ service: runtime.service, events: runtime.events }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  api = `http://127.0.0.1:${port}/execution`;
  wsUrl = `ws://127.0.0.1:${port}${WS_PATH}`;
  // Sign up and complete both login steps, including wallet ownership (SIWE).
  const { userId } = await auth.signUp('execution-user', 'execution-test-password');
  const { loginToken } = await auth.logIn('execution-user', 'execution-test-password');
  CONTEXT = { userId, walletId: USER.address.toLowerCase(), sessionId: 'e2e', source: 'USER' };
  const message = createSiweMessage({
    domain: DOMAIN, address: USER.address, uri: `https://${DOMAIN}`, version: '1', chainId: 31337, nonce: auth.createNonce(),
  });
  token = await auth.signIn(loginToken, message, await USER.signMessage({ message }), 'eoa');
});

after(async () => {
  if (!RUN) return;
  await ws.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
  await chain.stop();
});

/** prepare() for a two-transfer intent from USER, simulated "at" the current block, stored as a ticket. */
async function prepareTicket(requestId: string) {
  const intent: ExecutionIntent = ExecutionIntentSchema.parse({
    version: '1',
    requestId,
    chainId: 31337,
    account: { type: 'eoa', address: USER.address },
    steps: [
      { kind: 'native_transfer', to: ALICE, value: '100000000000000000', data: '0x' },
      { kind: 'native_transfer', to: BOB, value: '200000000000000000', data: '0x' },
    ],
  });
  // cacheTime 0: viem caches the block number for a few seconds, which would record a stale block here.
  const block = (await reader.getBlockNumber({ cacheTime: 0 })).toString();
  const harness = new Harness();
  harness.resolve = () => structuredClone(intent);
  harness.runStep = (n) => ({
    ...reportFor(n, {
      requestId,
      intentHash: hashExecutionIntent(intent),
      chain: { chainId: 31337, blockNumber: block, baseFeePerGas: '1' },
      account: { type: 'eoa', address: USER.address },
    }),
    steps: reportFor(n).steps,
  });
  const run = await createOrchestrator({ ...harness.dependencies(), newRunId: () => `e2e-${requestId}` })
    .prepare({ ...intent }, CONTEXT);
  assert.equal(run.result.status, 'awaiting_signature');
  return recordPreparedRun({ run, raw: intent, context: CONTEXT, ttlMs: 60_000 }).ticket!;
}

/** What the client does with a request: hand it to the wallet unchanged (Wagmi sendTransaction). */
function sendFromWallet(request: TransactionRequest): Promise<Hex> {
  const wallet = createWalletClient({ account: USER, chain: foundry, transport: http(chain.rpcUrl) });
  return wallet.sendTransaction({ to: request.to as Hex, value: BigInt(request.value), data: request.data as Hex });
}

/** Follows a ticket on the WebSocket, as the app does: auth, then ticket.subscribe; yields each update. */
async function subscribe(ticketId: string) {
  const socket = new WebSocket(wsUrl);
  const queue: Array<Record<string, any>> = [];
  let wake: (() => void) | undefined;
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Record<string, any>;
    if (message['type'] === 'ticket.update' && message['ticketId'] === ticketId && !String(message['replyTo'] ?? '').startsWith('v-')) {
      queue.push(message['update']);
    }
    if (message['type'] === 'error') queue.push({ error: message['code'] });
    wake?.();
  });
  await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
  socket.send(JSON.stringify({ id: 'a', type: 'auth', payload: { token } }));
  socket.send(JSON.stringify({ id: 's', type: 'ticket.subscribe', payload: { ticketId } }));
  /** The next update, or undefined when none arrives within `ms`. */
  const next = async (ms = 15_000): Promise<Record<string, any> | undefined> => {
    const deadline = Date.now() + ms;
    while (queue.length === 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, 100); });
    }
    return queue.shift();
  };
  return {
    next,
    /** Next update matching `predicate`, or undefined when none arrives in time. */
    async until(predicate: (update: Record<string, any>) => boolean) {
      for (let update = await next(); update; update = await next()) if (predicate(update)) return update;
      return undefined;
    },
    verifyStep: (stepIndex: number) => {
      socket.send(JSON.stringify({ id: `v-${stepIndex}`, type: 'ticket.verify_step', payload: { ticketId, stepIndex } }));
    },
    close: () => socket.close(),
  };
}

const post = (url: string, body: unknown) =>
  fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function authorizeStep(url: string, exerciseRecovery = false): Promise<string> {
  const claims = await Promise.all([post(`${url}/claim`, {}), post(`${url}/claim`, {})]);
  assert.deepEqual(claims.map((claim) => claim.status).sort(), [200, 409]);
  const claimed = await claims.find((claim) => claim.ok)!.json();
  let attemptId: string = claimed.steps.at(-1).attemptId;
  if (exerciseRecovery) {
    assert.equal((await post(`${url}/release`, { attemptId })).status, 200, 'failed preflight releases the claim');
    const reclaimed = await post(`${url}/claim`, {});
    assert.equal(reclaimed.status, 200);
    const released = attemptId;
    attemptId = (await reclaimed.json()).steps.at(-1).attemptId;
    assert.equal((await post(`${url}/authorize`, { attemptId: released })).status, 409);
    const replacement = await post(`${url}/claim`, { replaces: attemptId });
    assert.equal(replacement.status, 200);
    const stale = attemptId;
    attemptId = (await replacement.json()).steps.at(-1).attemptId;
    assert.equal((await post(`${url}/authorize`, { attemptId: stale })).status, 409);
    assert.equal((await post(`${url}/release`, { attemptId: stale })).status, 409);
  }
  assert.equal((await post(`${url}/authorize`, { attemptId })).status, 200);
  // A signing attempt can now be manually released after checking the wallet and chain.
  // Keep this attempt active so the following assertions exercise the live send path.
  assert.equal((await post(`${url}/authorize`, { attemptId })).status, 409);
  assert.equal((await post(`${url}/claim`, { replaces: attemptId })).status, 409);
  return attemptId;
}

test('claim → the wallet sends each step → 202 → verified on chain → pushed over the WebSocket → succeeded', options, async () => {
  const ticket = await prepareTicket('e2e-two-transfers');
  const before = await reader.getBalance({ address: ALICE });
  const events = await subscribe(ticket.id);
  assert.equal((await events.next())?.['ticket']['status'], 'awaiting_approval');

  for (const request of ticket.transactionRequests) {
    const url = `${api}/tickets/${ticket.id}/steps/${request.stepIndex}`;
    const attemptId = await authorizeStep(url, request.stepIndex === 1);
    const txHash = await sendFromWallet(request);
    assert.equal((await post(url, { txHash, attemptId })).status, 202);
    assert.equal((await post(url, { txHash, attemptId })).status, 202, 'recover a lost submit response');
    events.verifyStep(request.stepIndex);
    const confirmed = await events.until((event) => event['ticket']['executedSteps'] === request.stepIndex);
    assert.ok(confirmed, `step ${request.stepIndex} confirmed over the WebSocket`);
  }

  const final = await (await fetch(`${api}/tickets/${ticket.id}`, { headers: { authorization: `Bearer ${token}` } }))
    .json() as Record<string, any>;
  assert.equal(final['ticket']['status'], 'succeeded');
  assert.deepEqual(final['steps'].map((step: { status: string }) => step.status), ['confirmed', 'confirmed']);
  assert.equal(await reader.getBalance({ address: ALICE }) - before, 100000000000000000n);
  assert.equal(await events.next(1_000), undefined, 'nothing is pushed after the final state');
  events.close();
});

test('an interrupted wallet response can be settled by reporting the mined hash', options, async () => {
  const ticket = await prepareTicket('e2e-recover-hash');
  const url = `${api}/tickets/${ticket.id}/steps/1`;
  const attemptId = await authorizeStep(url);
  const request = ticket.transactionRequests[0]!;
  const wrong = await sendFromWallet({ ...request, value: '1' });
  const rejected = await post(`${url}/recover`, { attemptId, txHash: wrong });
  assert.equal(rejected.status, 422);
  const txHash = await sendFromWallet(request);
  const recovered = await post(`${url}/recover`, { attemptId, txHash });
  assert.equal(recovered.status, 200);
  const result = await recovered.json();
  assert.equal(result.ticket.executedSteps, 1);
  assert.equal(result.steps[0].status, 'confirmed');
  assert.equal(result.steps[0].txHash, txHash);
});

test('if the wallet sends something else, the ticket fails and says what differed', options, async () => {
  const ticket = await prepareTicket('e2e-tampered');
  const events = await subscribe(ticket.id);
  const attemptId = await authorizeStep(`${api}/tickets/${ticket.id}/steps/1`);
  const txHash = await sendFromWallet({ ...ticket.transactionRequests[0]!, value: '1' });
  await post(`${api}/tickets/${ticket.id}/steps/1`, { txHash, attemptId });
  events.verifyStep(1);
  const failed = await events.until((event) => event['ticket']['status'] === 'failed');
  assert.equal(failed?.['ticket']['reasonCode'], 'tx_mismatch_value');
  events.close();
});

test('a transaction from before the simulation cannot be passed off as a step', options, async () => {
  const old = await sendFromWallet({
    stepIndex: 1, chainId: 31337, from: USER.address, to: ALICE, value: '100000000000000000', data: '0x',
  });
  await reader.waitForTransactionReceipt({ hash: old });
  const ticket = await prepareTicket('e2e-replay');
  const events = await subscribe(ticket.id);
  const attemptId = await authorizeStep(`${api}/tickets/${ticket.id}/steps/1`);
  await post(`${api}/tickets/${ticket.id}/steps/1`, { txHash: old, attemptId });
  events.verifyStep(1);
  const released = await events.until((event) => event['notice'] !== undefined);
  assert.deepEqual(released?.['notice'], { stepIndex: 1, code: 'tx_not_for_ticket', txHash: old.toLowerCase() });
  assert.equal(released?.['ticket']['executedSteps'], 0);
  events.close();
});
