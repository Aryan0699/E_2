/**
 * The app's own client code (API client, SSE stream, runner) against the real backend on a real local chain.
 * Only the browser wallet is replaced: a viem wallet with Anvil's public test key #0 stands in for MetaMask.
 *
 *   npm run test:e2e        (needs anvil; starts its own chain, database and execution server)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { closeDatabase, initDatabase } from '../../../core/src/db/index.js';
import {
  createExecutionHttpServer,
  createExecutionRuntime,
  createViemExecutionVerifier,
  type ExecutionRuntime,
  recordPreparedRun,
} from '../../../core/src/execution/index.js';
import { createOrchestrator } from '../../../core/src/orchestrator/index.js';
import { executionTicketStore } from '../../../core/src/repositories/execution-tickets/index.js';
import { ExecutionIntentSchema, hashExecutionIntent } from '../../../core/src/simulator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../../core/test/helpers.js';
import { startSourceChain, type SourceChain } from '../../../core/test/integration/simulator/anvil.helpers.js';
import { CONTEXT, Harness, cut, reportFor } from '../../../core/test/unit/orchestrator/fakes.js';
import { createExecutionApi, type ExecutionApi } from '../../src/execution/api.js';
import { openTicketStream } from '../../src/execution/events.js';
import { runTicket, type PendingHashStore, type WalletPort } from '../../src/execution/runner.js';
import type { TicketUpdate } from '../../src/execution/types.js';

const RUN = process.env['RUN_EXECUTION_E2E'] === '1';
const options = { skip: RUN ? false : 'set RUN_EXECUTION_E2E=1 (needs anvil)' };

const USER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

let chain: SourceChain;
let dir: string;
let runtime: ExecutionRuntime;
let server: ReturnType<typeof createExecutionHttpServer>;
let api: ExecutionApi;
let reader: ReturnType<typeof createPublicClient>;

before(async () => {
  if (!RUN) return;
  chain = await startSourceChain();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'web-e2e-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  reader = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl), pollingInterval: 50 });
  const client = reader;
  runtime = createExecutionRuntime({
    store: executionTicketStore,
    verifier: createViemExecutionVerifier({
      clientFor: (id) => (id === 31337 ? client : undefined),
      confirmations: 1,
      receiptTimeoutMs: 5_000,
      pollingIntervalMs: 50,
    }),
    logger: null,
    retryDelayMs: () => 50,
  });
  runtime.watcher.start();
  server = createExecutionHttpServer({
    service: runtime.service,
    events: runtime.events,
    authenticate: (request) => {
      const userId = request.headers['x-dev-user'];
      return typeof userId === 'string' ? { userId, sessionId: 's', source: 'USER' } : undefined;
    },
    logger: null,
  });
  await new Promise<void>((resolve) => server.server.listen(0, '127.0.0.1', resolve));
  api = createExecutionApi({
    baseUrl: `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`,
    headers: () => ({ 'x-dev-user': CONTEXT.userId }),
  });
});

after(async () => {
  if (!RUN) return;
  await server.close();
  await runtime.watcher.stop();
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
  await chain.stop();
});

async function prepareTicket(requestId: string) {
  const intent = ExecutionIntentSchema.parse({
    version: '1',
    requestId,
    chainId: 31337,
    account: { type: 'eoa', address: USER.address },
    steps: [
      { kind: 'native_transfer', to: ALICE, value: '100000000000000000', data: '0x' },
      { kind: 'native_transfer', to: BOB, value: '200000000000000000', data: '0x' },
    ],
  });
  const block = (await reader.getBlockNumber({ cacheTime: 0 })).toString();
  const harness = new Harness();
  harness.resolve = () => structuredClone(intent);
  harness.runStep = (n) => ({
    ...reportFor(n, {
      requestId,
      intentHash: hashExecutionIntent(cut(intent, n)),
      chain: { chainId: 31337, blockNumber: block, baseFeePerGas: '1' },
      account: { type: 'eoa', address: USER.address },
    }),
    steps: reportFor(n).steps,
  });
  const run = await createOrchestrator({ ...harness.dependencies(), newRunId: () => `web-${requestId}` })
    .prepare({ ...intent }, CONTEXT);
  return recordPreparedRun({ run, raw: intent, context: CONTEXT, ttlMs: 60_000 }).ticket!;
}

/** MetaMask stand-in: sends exactly what it is given. */
function testWallet(): WalletPort & { sent: number } {
  const wallet = createWalletClient({ account: USER, chain: foundry, transport: http(chain.rpcUrl) });
  const port = {
    sent: 0,
    account: () => USER.address,
    chainId: () => 31337,
    switchChain: async () => undefined,
    sendTransaction: async (parameters: Parameters<WalletPort['sendTransaction']>[0]) => {
      port.sent += 1;
      return wallet.sendTransaction({ ...parameters, account: USER, chain: foundry }) as Promise<Hex>;
    },
  };
  return port;
}

function memoryStore(): PendingHashStore {
  const data = new Map<string, string>();
  return { get: (k) => data.get(k) ?? null, set: (k, v) => void data.set(k, v), remove: (k) => void data.delete(k) };
}

/** What useTicket does: follow the SSE stream and let the runner wait on it. */
function follow(ticketId: string) {
  let latest: TicketUpdate | undefined;
  const waiters = new Set<{ predicate: (u: TicketUpdate) => boolean; resolve: (u: TicketUpdate) => void }>();
  const seen: TicketUpdate[] = [];
  let first: (u: TicketUpdate) => void = () => undefined;
  const ready = new Promise<TicketUpdate>((resolve) => { first = resolve; });
  const stream = openTicketStream({
    url: api.eventsUrl(ticketId),
    headers: api.headers(),
    onUpdate: (update) => {
      latest = update;
      seen.push(update);
      first(update);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(update)) {
          waiters.delete(waiter);
          waiter.resolve(update);
        }
      }
    },
  });
  const waitFor = (predicate: (u: TicketUpdate) => boolean) =>
    latest && predicate(latest) ? Promise.resolve(latest) : new Promise<TicketUpdate>((resolve) => waiters.add({ predicate, resolve }));
  return { ready, waitFor, seen, close: () => stream.close() };
}

test('the app approves and sends both steps; the chain confirms them; the user sees it live', options, async () => {
  const ticket = await prepareTicket('two-transfers');
  const before = await reader.getBalance({ address: BOB });
  const live = follow(ticket.id);
  const start = await live.ready;
  assert.equal(start.ticket.status, 'awaiting_approval');
  assert.equal(start.ticket.simulation?.steps.length, 2, 'the review screen has the simulation');

  const wallet = testWallet();
  const outcome = await runTicket(start, { api, wallet, pending: memoryStore(), waitFor: live.waitFor });
  assert.equal(outcome.outcome, 'succeeded');
  assert.equal(wallet.sent, 2);
  assert.equal(await reader.getBalance({ address: BOB }) - before, 200000000000000000n);
  assert.deepEqual(
    [...new Set(live.seen.map((u) => `${u.ticket.status}:${u.ticket.executedSteps}`))],
    ['awaiting_approval:0', 'approved:0', 'executing:0', 'executing:1', 'succeeded:2'],
  );
  live.close();
});

test('after a reload mid-run, the app continues from the next step and never re-sends a confirmed one', options, async () => {
  const ticket = await prepareTicket('reload');
  const first = follow(ticket.id);
  const wallet = testWallet();
  // First page: approve and send step 1, then the page "reloads" (we stop after step 1 is confirmed).
  await api.approve(ticket.id, ticket.intentHash as Hex);
  const request = ticket.transactionRequests[0]!;
  const hash = await wallet.sendTransaction({
    account: USER.address, chainId: 31337, to: request.to as Hex, value: BigInt(request.value), data: '0x',
  });
  await api.submitStep(ticket.id, 1, hash);
  await first.waitFor((u) => u.ticket.executedSteps === 1);
  first.close();

  // Second page: opens the same ticket and presses "Continue sending".
  const second = follow(ticket.id);
  const start = await second.ready;
  assert.equal(start.ticket.executedSteps, 1);
  const outcome = await runTicket(start, { api, wallet, pending: memoryStore(), waitFor: second.waitFor });
  assert.equal(outcome.outcome, 'succeeded');
  assert.equal(wallet.sent, 2, 'step 1 once, step 2 once');
  second.close();
});
