/**
 * The whole user-wallet path on a real local chain, the way the app drives it:
 *
 *   prepare() → ticket → POST approve → for each step: the wallet sends the request unchanged (as the client would,
 *   through Wagmi) → POST the hash (202 at once) → the watcher verifies it on chain → SSE pushes the result
 *
 * The orchestrator's checks use the unit-test fakes (their behaviour is covered elsewhere); the ticket store,
 * service, watcher, verifier, HTTP/SSE, chain and wallet are real. Runs with `npm run test:execution-e2e`.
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

import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import type { TransactionRequest } from '../../../src/domain/transaction-request.js';
import {
  createExecutionHttpServer,
  createExecutionRuntime,
  createViemExecutionVerifier,
  type ExecutionRuntime,
  recordPreparedRun,
} from '../../../src/execution/index.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { executionTicketStore } from '../../../src/repositories/execution-tickets/index.js';
import { ExecutionIntentSchema, hashExecutionIntent, type ExecutionIntent } from '../../../src/simulator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { CONTEXT, Harness, cut, reportFor } from '../../unit/orchestrator/fakes.js';
import { startSourceChain, type SourceChain } from '../simulator/anvil.helpers.js';

const RUN = process.env['RUN_EXECUTION_E2E'] === '1';
const options = { skip: RUN ? false : 'set RUN_EXECUTION_E2E=1 (needs anvil)' };

// Anvil's well-known development key #0 (public): stands in for the user's browser wallet.
const USER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const SESSION = { 'x-test-user': CONTEXT.userId };
const JSON_SESSION = { ...SESSION, 'content-type': 'application/json' };

let chain: SourceChain;
let dir: string;
let runtime: ExecutionRuntime;
let server: ReturnType<typeof createExecutionHttpServer>;
let api: string;
let reader: ReturnType<typeof createPublicClient>;

before(async () => {
  if (!RUN) return;
  chain = await startSourceChain();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-e2e-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  reader = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl), pollingInterval: 50 });
  const client = reader;
  runtime = createExecutionRuntime({
    store: executionTicketStore,
    verifier: createViemExecutionVerifier({
      clientFor: (chainId) => (chainId === 31337 ? client : undefined),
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
      const userId = request.headers['x-test-user'];
      return typeof userId === 'string' ? { userId, sessionId: 's', source: 'USER' } : undefined;
    },
    logger: null,
  });
  await new Promise<void>((resolve) => server.server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});

after(async () => {
  if (!RUN) return;
  await server.close();
  await runtime.watcher.stop();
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
      intentHash: hashExecutionIntent(cut(intent, n)),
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

/** A minimal EventSource: yields each `ticket` event's data. */
async function subscribe(ticketId: string) {
  const abort = new AbortController();
  const response = await fetch(`${api}/tickets/${ticketId}/events`, { headers: SESSION, signal: abort.signal });
  const stream = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const next = async (): Promise<Record<string, any> | undefined> => {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split('\n').find((line) => line.startsWith('data: '));
        if (block.includes('event: ticket') && data) return JSON.parse(data.slice(6)) as Record<string, any>;
        continue;
      }
      const { value, done } = await stream.read();
      if (done) return undefined;
      buffer += decoder.decode(value, { stream: true });
    }
  };
  return {
    next,
    /** Next event matching `predicate`, or undefined when the stream ends first. */
    async until(predicate: (event: Record<string, any>) => boolean) {
      for (let event = await next(); event; event = await next()) if (predicate(event)) return event;
      return undefined;
    },
    close: () => abort.abort(),
  };
}

const post = (url: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: JSON_SESSION, body: JSON.stringify(body) });

test('approve → the wallet sends each step → 202 → verified on chain → pushed over SSE → succeeded', options, async () => {
  const ticket = await prepareTicket('e2e-two-transfers');
  const before = await reader.getBalance({ address: ALICE });
  const events = await subscribe(ticket.id);
  assert.equal((await events.next())?.['ticket']['status'], 'awaiting_approval');

  assert.equal((await post(`${api}/tickets/${ticket.id}/approve`, { intentHash: ticket.intentHash })).status, 200);
  for (const request of ticket.transactionRequests) {
    const txHash = await sendFromWallet(request);
    assert.equal((await post(`${api}/tickets/${ticket.id}/steps/${request.stepIndex}`, { txHash })).status, 202);
    const confirmed = await events.until((event) => event['ticket']['executedSteps'] === request.stepIndex);
    assert.ok(confirmed, `step ${request.stepIndex} confirmed over SSE`);
  }

  const final = await (await fetch(`${api}/tickets/${ticket.id}`, { headers: SESSION })).json() as Record<string, any>;
  assert.equal(final['ticket']['status'], 'succeeded');
  assert.deepEqual(final['steps'].map((step: { status: string }) => step.status), ['confirmed', 'confirmed']);
  assert.equal(await reader.getBalance({ address: ALICE }) - before, 100000000000000000n);
  assert.equal(await events.next(), undefined, 'the stream ends at the final state');
});

test('if the wallet sends something else, the ticket fails and says what differed', options, async () => {
  const ticket = await prepareTicket('e2e-tampered');
  await post(`${api}/tickets/${ticket.id}/approve`, { intentHash: ticket.intentHash });
  const events = await subscribe(ticket.id);
  const txHash = await sendFromWallet({ ...ticket.transactionRequests[0]!, value: '1' });
  await post(`${api}/tickets/${ticket.id}/steps/1`, { txHash });
  const failed = await events.until((event) => event['ticket']['status'] === 'failed');
  assert.equal(failed?.['ticket']['reasonCode'], 'tx_mismatch_value');
});

test('a transaction from before the simulation cannot be passed off as a step', options, async () => {
  const old = await sendFromWallet({
    stepIndex: 1, chainId: 31337, from: USER.address, to: ALICE, value: '100000000000000000', data: '0x',
  });
  await reader.waitForTransactionReceipt({ hash: old });
  const ticket = await prepareTicket('e2e-replay');
  await post(`${api}/tickets/${ticket.id}/approve`, { intentHash: ticket.intentHash });
  const events = await subscribe(ticket.id);
  await post(`${api}/tickets/${ticket.id}/steps/1`, { txHash: old });
  const released = await events.until((event) => event['notice'] !== undefined);
  assert.deepEqual(released?.['notice'], { stepIndex: 1, code: 'tx_not_for_ticket', txHash: old.toLowerCase() });
  assert.equal(released?.['ticket']['executedSteps'], 0);
  events.close();
});
