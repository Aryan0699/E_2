import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeAbiParameters, encodeEventTopics, parseAbiItem, type TransactionReceipt } from 'viem';
import { receiptTokenSpending } from '../../../src/execution/token-spending.js';
import { createViemExecutionVerifier, type VerifierChainClient } from '../../../src/execution/viem-verifier.js';

const wallet = '0x1111111111111111111111111111111111111111';
const router = '0x2222222222222222222222222222222222222222';
const token = '0x3333333333333333333333333333333333333333';
const secondToken = '0x4444444444444444444444444444444444444444';
const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
function event(from: `0x${string}`, to: `0x${string}`, value: bigint, address = token) {
  return { address, topics: encodeEventTopics({ abi: [transfer], args: { from, to } }),
    data: encodeAbiParameters([{ type: 'uint256' }], [value]) } as TransactionReceipt['logs'][number];
}

test('receipt spending aggregates transfers, refunds and self transfers per token and wallet', () => {
  assert.deepEqual(receiptTokenSpending({ logs: [
    event(wallet, router, 60n), event(wallet, router, 40n), event(router, wallet, 20n),
    event(wallet, wallet, 900n), event(router, token, 500n),
    event(router, wallet, 50n, secondToken),
  ] }, wallet), { [token]: '80', [secondToken]: '0' });
});

test('unknown events and NFT transfers do not manufacture token spending', () => {
  const nft = event(wallet, router, 100n);
  assert.deepEqual(receiptTokenSpending({ logs: [
    { ...nft, topics: [...nft.topics, nft.data], data: '0x' },
    { ...nft, data: '0x' }, { ...nft, topics: [] },
  ] }, wallet), {});
});

test('verifier exposes receipt spending only for a matching successful transaction', async () => {
  const txHash = `0x${'a'.repeat(64)}` as const;
  let status = 'success';
  let value = 0n;
  const client = {
    getChainId: async () => 1,
    getTransaction: async () => ({ hash: txHash, chainId: 1, from: wallet, to: router, value, input: '0x', nonce: 1 }),
    waitForTransactionReceipt: async () => ({ transactionHash: txHash, blockNumber: 101n, status, logs: [event(wallet, router, 80n)] }),
  } as unknown as VerifierChainClient;
  const verifier = createViemExecutionVerifier({ clientFor: () => client, confirmations: 1, receiptTimeoutMs: 100 });
  const input = { txHash, afterBlock: 100n, request: { stepIndex: 1, chainId: 1, from: wallet, to: router, value: '0', data: '0x' } };
  assert.deepEqual(await verifier.verify(input), { kind: 'confirmed', txHash, blockNumber: '101', nonce: 1, tokenSpending: { [token]: '80' } });
  status = 'reverted';
  assert.equal('tokenSpending' in await verifier.verify(input), false);
  status = 'success';
  value = 1n;
  assert.equal('tokenSpending' in await verifier.verify(input), false);
});

test('reconciliation does not attach an identical transaction without a pinned nonce', async () => {
  const txHash = `0x${'b'.repeat(64)}` as const;
  const client = {
    getChainId: async () => 1,
    getBlockNumber: async () => 101n,
    getTransactionCount: async () => 1,
    getBlock: async () => ({ transactions: [{ hash: txHash, chainId: 1, from: wallet, to: router, value: 0n, input: '0x', nonce: 0 }] }),
    getTransactionReceipt: async () => ({ transactionHash: txHash, blockNumber: 101n, status: 'success', logs: [] }),
  } as unknown as VerifierChainClient;
  const verifier = createViemExecutionVerifier({ clientFor: () => client, confirmations: 1, receiptTimeoutMs: 100 });
  const request = { stepIndex: 1, chainId: 1, from: wallet, to: router, value: '0', data: '0x' };
  assert.deepEqual(await verifier.reconcile!({ request, afterBlock: 100n }), {
    kind: 'possible_match', txHash, blockNumber: '101',
  });
  assert.equal((await verifier.reconcile!({ request: { ...request, nonce: '0' }, afterBlock: 100n })).kind, 'found');
});
