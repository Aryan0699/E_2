/**
 * The whole user-wallet path on a real local chain:
 *
 *   prepare() → ticket → approve(intentHash) → for each step: the wallet sends the request unchanged (as the client
 *   would, through Wagmi) → submitStep(txHash) → verified on chain → succeeded
 *
 * The orchestrator's checks use the unit-test fakes (their behaviour is covered elsewhere); the ticket store,
 * service, verifier, chain and wallet are real. Runs with `npm run test:execution-e2e`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import type { TransactionRequest } from '../../../src/domain/transaction-request.js';
import { createExecutionService, createViemExecutionVerifier, type ExecutionService } from '../../../src/execution/index.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { createExecutionTicket, executionTicketStore } from '../../../src/repositories/execution-tickets/index.js';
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

let chain: SourceChain;
let dir: string;
let service: ExecutionService;
let reader: ReturnType<typeof createPublicClient>;

before(async () => {
  if (!RUN) return;
  chain = await startSourceChain();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-e2e-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  reader = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl) });
  const client = reader;
  service = createExecutionService({
    store: executionTicketStore,
    verifier: createViemExecutionVerifier({
      clientFor: (chainId) => (chainId === 31337 ? client : undefined),
      confirmations: 1,
      receiptTimeoutMs: 5_000,
      pollingIntervalMs: 50,
    }),
    logger: null,
  });
});

after(async () => {
  if (!RUN) return;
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
  harness.runStep = (n) => {
    const base = reportFor(n);
    return {
      ...reportFor(n, {
        requestId,
        intentHash: hashExecutionIntent(cut(intent, n)),
        chain: { chainId: 31337, blockNumber: block, baseFeePerGas: '1' },
        account: { type: 'eoa', address: USER.address },
      }),
      steps: base.steps,
    };
  };
  const run = await createOrchestrator({ ...harness.dependencies(), newRunId: () => `e2e-${requestId}` })
    .prepare({ ...intent }, CONTEXT);
  assert.equal(run.result.status, 'awaiting_signature');
  return createExecutionTicket({ run, context: CONTEXT, ttlMs: 60_000 });
}

/** What the client does with a request: hand it to the wallet unchanged (Wagmi sendTransaction). */
function sendFromWallet(request: TransactionRequest): Promise<Hex> {
  const wallet = createWalletClient({ account: USER, chain: foundry, transport: http(chain.rpcUrl) });
  return wallet.sendTransaction({
    to: request.to as Hex,
    value: BigInt(request.value),
    data: request.data as Hex,
  });
}

test('prepare → approve → the wallet sends each step → verified on chain → succeeded', options, async () => {
  const ticket = await prepareTicket('e2e-two-transfers');
  const before = await reader.getBalance({ address: ALICE });

  const approved = service.approve(ticket.id, { intentHash: ticket.intentHash }, CONTEXT);
  assert.ok(approved.ok);

  for (const request of ticket.transactionRequests) {
    const txHash = await sendFromWallet(request);
    const response = await service.submitStep(ticket.id, { stepIndex: request.stepIndex, txHash }, CONTEXT);
    assert.ok(response.ok, response.ok ? '' : response.code);
  }

  const final = service.getTicket(ticket.id, CONTEXT);
  assert.ok(final.ok);
  if (!final.ok) return;
  assert.equal(final.ticket.status, 'succeeded');
  assert.equal(final.ticket.executedSteps, 2);
  assert.deepEqual(final.steps.map((step) => step.status), ['confirmed', 'confirmed']);
  assert.equal(await reader.getBalance({ address: ALICE }) - before, 100000000000000000n);
});

test('if the wallet sends something else, the ticket fails and says what differed', options, async () => {
  const ticket = await prepareTicket('e2e-tampered');
  service.approve(ticket.id, { intentHash: ticket.intentHash }, CONTEXT);
  const first = ticket.transactionRequests[0]!;
  const txHash = await sendFromWallet({ ...first, value: '1' });
  const response = await service.submitStep(ticket.id, { stepIndex: 1, txHash }, CONTEXT);
  assert.ok(response.ok);
  assert.equal(response.ok && response.ticket.status, 'failed');
  assert.equal(response.ok && response.ticket.reasonCode, 'tx_mismatch_value');
});

test('a transaction from before the simulation cannot be passed off as a step', options, async () => {
  const old = await sendFromWallet({
    stepIndex: 1, chainId: 31337, from: USER.address, to: ALICE, value: '100000000000000000', data: '0x',
  });
  await reader.waitForTransactionReceipt({ hash: old });
  const ticket = await prepareTicket('e2e-replay');
  service.approve(ticket.id, { intentHash: ticket.intentHash }, CONTEXT);
  const response = await service.submitStep(ticket.id, { stepIndex: 1, txHash: old }, CONTEXT);
  assert.equal(response.ok, false);
  assert.equal(!response.ok && response.code, 'tx_not_for_ticket');
  assert.equal(executionTicketStore.get(ticket.id, Date.now())?.executedSteps, 0);
});
