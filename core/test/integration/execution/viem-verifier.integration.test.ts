/**
 * The viem verifier against a real local chain. Needs Anvil; runs with `npm run test:execution-e2e`.
 * Uses Anvil's public test accounts only.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import type { TransactionRequest } from '../../../src/domain/transaction-request.js';
import { createViemExecutionVerifier, type ExecutionVerifier } from '../../../src/execution/index.js';
import { startSourceChain, type SourceChain } from '../simulator/anvil.helpers.js';

const RUN = process.env['RUN_EXECUTION_E2E'] === '1';
const options = { skip: RUN ? false : 'set RUN_EXECUTION_E2E=1 (needs anvil)' };

// Anvil's well-known development keys (public).
const SENDER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const OTHER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const RECIPIENT = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
/** Creation code for a contract whose code always reverts (runtime: PUSH1 0 PUSH1 0 REVERT). */
const REVERTER_CREATION = '0x6460006000fd6000526005601bf3';

let chain: SourceChain;
let verifier: ExecutionVerifier;
let reader: ReturnType<typeof createPublicClient>;

before(async () => {
  if (!RUN) return;
  chain = await startSourceChain();
  const client = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl) });
  reader = client;
  verifier = createViemExecutionVerifier({
    clientFor: (chainId) => (chainId === 31337 ? client : undefined),
    confirmations: 1,
    receiptTimeoutMs: 1_500,
    pollingIntervalMs: 50,
  });
});

after(async () => {
  if (RUN) await chain.stop();
});

function walletFor(account: typeof SENDER) {
  return createWalletClient({ account, chain: foundry, transport: http(chain.rpcUrl) });
}

async function send(account: typeof SENDER, tx: { to?: Hex; value?: bigint; data?: Hex; gas?: bigint }) {
  const hash = await walletFor(account).sendTransaction({ to: RECIPIENT, value: 1000n, ...tx });
  const receipt = await reader.waitForTransactionReceipt({ hash });
  return { hash, receipt };
}

function requestFor(overrides: Partial<TransactionRequest> = {}): TransactionRequest {
  return {
    stepIndex: 1,
    chainId: 31337,
    from: SENDER.address,
    to: RECIPIENT,
    value: '1000',
    data: '0x',
    ...overrides,
  };
}

test('a matching mined transaction is confirmed, with its block and nonce', options, async () => {
  const { hash, receipt } = await send(SENDER, {});
  const result = await verifier.verify({ request: requestFor(), txHash: hash, afterBlock: receipt.blockNumber - 1n });
  assert.equal(result.kind, 'confirmed');
  if (result.kind !== 'confirmed') return;
  assert.equal(result.txHash, hash);
  assert.equal(result.blockNumber, receipt.blockNumber.toString());
  assert.equal(typeof result.nonce, 'number');
});

test('a transaction that differs from the request is a mismatch naming the field', options, async () => {
  const { hash, receipt } = await send(SENDER, {});
  const afterBlock = receipt.blockNumber - 1n;
  const tx = await reader.getTransaction({ hash });
  const cases: Array<[Partial<TransactionRequest>, string]> = [
    [{ value: '999' }, 'value'],
    [{ to: SENDER.address }, 'to'],
    [{ data: '0xabcd' }, 'data'],
    [{ nonce: String(tx.nonce + 1) }, 'nonce'],
    [{ gas: String(tx.gas + 1n) }, 'gas'],
  ];
  for (const [overrides, field] of cases) {
    const result = await verifier.verify({ request: requestFor(overrides), txHash: hash, afterBlock });
    assert.equal(result.kind, 'mismatch', field);
    assert.equal(result.kind === 'mismatch' && result.field, field);
  }
  const pinned = { nonce: String(tx.nonce), gas: String(tx.gas) };
  assert.equal((await verifier.verify({ request: requestFor(pinned), txHash: hash, afterBlock })).kind, 'confirmed');
});

test("someone else's transaction is not for the ticket", options, async () => {
  const { hash, receipt } = await send(OTHER, {});
  const result = await verifier.verify({ request: requestFor(), txHash: hash, afterBlock: receipt.blockNumber - 1n });
  assert.deepEqual(result, { kind: 'not_for_ticket', reason: 'wrong_sender' });
});

test('a transaction mined at or before the simulated block is not for the ticket', options, async () => {
  const { hash, receipt } = await send(SENDER, {});
  const result = await verifier.verify({ request: requestFor(), txHash: hash, afterBlock: receipt.blockNumber });
  assert.deepEqual(result, { kind: 'not_for_ticket', reason: 'mined_before_simulation' });
});

test('a reverted transaction is reported as reverted', options, async () => {
  const deployHash = await walletFor(SENDER).deployContract({ abi: [], bytecode: REVERTER_CREATION });
  const deployed = await reader.waitForTransactionReceipt({ hash: deployHash });
  const reverter = deployed.contractAddress;
  assert.ok(reverter);
  const { hash, receipt } = await send(SENDER, { to: reverter, value: 0n, data: '0x01', gas: 100_000n });
  assert.equal(receipt.status, 'reverted');
  const result = await verifier.verify({
    request: requestFor({ to: reverter, value: '0', data: '0x01' }),
    txHash: hash,
    afterBlock: receipt.blockNumber - 1n,
  });
  assert.equal(result.kind, 'reverted');
});

test('an unknown hash is pending after the wait', options, async () => {
  const result = await verifier.verify({ request: requestFor(), txHash: `0x${'12'.repeat(32)}`, afterBlock: 0n });
  assert.deepEqual(result, { kind: 'pending' });
});

test('a chain without an RPC, or an RPC on another chain, is unavailable', options, async () => {
  const none = await verifier.verify({ request: requestFor({ chainId: 8453 }), txHash: `0x${'34'.repeat(32)}`, afterBlock: 0n });
  assert.deepEqual(none, { kind: 'unavailable', reason: 'no_rpc_for_chain' });
  const client = createPublicClient({ transport: http(chain.rpcUrl) });
  const wrongChain = createViemExecutionVerifier({ clientFor: () => client, confirmations: 1, receiptTimeoutMs: 500 });
  const result = await wrongChain.verify({ request: requestFor({ chainId: 1 }), txHash: `0x${'56'.repeat(32)}`, afterBlock: 0n });
  assert.deepEqual(result, { kind: 'unavailable', reason: 'rpc_wrong_chain' });
});
