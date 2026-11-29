import assert from 'node:assert/strict';
import { test } from 'vitest';

import { encodeFunctionData, erc20Abi } from 'viem';

import { swapProgress } from '../labels.js';
import { ExecutionApiNetworkError, createExecutionApi } from '../api.js';
import { describeRequest, formatSignedEth, formatTokenChange, toSendParameters } from '../transaction.js';
import type { SimulationSummary, TransactionRequest } from '../types.js';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x4444444444444444444444444444444444444444';
const ALICE = '0x2222222222222222222222222222222222222222';

// --- SSE ---------------------------------------------------------------------------------------------------------

test('the API client sends JSON with credentials and the configured headers, and returns the server answer', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const api = createExecutionApi({
    baseUrl: '/api/execution/',
    headers: () => ({ authorization: 'Bearer test-token' }),
    fetch: async (url, init) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ ok: false, code: 'step_out_of_order', retryable: false }), { status: 409 });
    },
  });
  const result = await api.submitStep('t/1', 2, `0x${'12'.repeat(32)}`);
  assert.deepEqual(result, { ok: false, code: 'step_out_of_order', retryable: false });
  assert.equal(seen[0]?.url, '/api/execution/tickets/t%2F1/steps/2');
  assert.equal(seen[0]?.init.method, 'POST');
  assert.equal(seen[0]?.init.credentials, 'include');
  const headers = seen[0]?.init.headers as Record<string, string>;
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['authorization'], 'Bearer test-token');
  assert.deepEqual(JSON.parse(String(seen[0]?.init.body)), { txHash: `0x${'12'.repeat(32)}` });
});

test('the API client reports network failures and non-JSON answers distinctly', async () => {
  const offline = createExecutionApi({ baseUrl: '', fetch: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(offline.getTicket('t'), ExecutionApiNetworkError);
  const proxyError = createExecutionApi({ baseUrl: '', fetch: async () => new Response('<html>bad gateway</html>', { status: 502 }) });
  assert.deepEqual(await proxyError.getTicket('t'), { ok: false, code: 'http_502', retryable: true });
});

// --- Requests ----------------------------------------------------------------------------------------------------

test('a request becomes wallet parameters without changing anything', () => {
  const request: TransactionRequest = {
    stepIndex: 1, chainId: 8453, from: ACCOUNT, to: ALICE, value: '123456789012345678901', data: '0x',
    gas: '21000', nonce: '9', maxFeePerGas: '30', maxPriorityFeePerGas: '2',
  };
  assert.deepEqual(toSendParameters(request), {
    account: ACCOUNT, chainId: 8453, to: ALICE, value: 123456789012345678901n, data: '0x',
    gas: 21000n, nonce: 9, maxFeePerGas: 30n, maxPriorityFeePerGas: 2n,
  });
  const minimal = toSendParameters({ stepIndex: 1, chainId: 1, from: ACCOUNT, to: ALICE, value: '0', data: '0x' });
  assert.deepEqual(Object.keys(minimal).sort(), ['account', 'chainId', 'data', 'to', 'value'], 'the wallet picks gas, nonce, fees');
});

test('requests are described from their own data: native, token transfer, contract call', () => {
  const simulation = {
    total: { tokenChanges: [{ token: TOKEN, symbol: 'USDC', decimals: 6, change: '-1500000' }] },
    steps: [],
  } as unknown as SimulationSummary;
  const base = { stepIndex: 1, chainId: 1, from: ACCOUNT };
  assert.deepEqual(describeRequest({ ...base, to: ALICE, value: '1500000000000000000', data: '0x' }, null), {
    kind: 'native_transfer', to: ALICE, amount: '1.5 ETH',
  });
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [ALICE, 1_500_000n] });
  assert.deepEqual(describeRequest({ ...base, to: TOKEN, value: '0', data }, simulation), {
    kind: 'token_transfer', token: TOKEN, to: ALICE, amount: '1.5', symbol: 'USDC',
  });
  assert.equal((describeRequest({ ...base, to: TOKEN, value: '0', data }, null) as { amount: string }).amount, '1500000 units');
  assert.equal(describeRequest({ ...base, to: TOKEN, value: '0', data: '0xdeadbeef' }, null).kind, 'contract_call');
});

test('signed amounts are formatted with their sign', () => {
  assert.equal(formatSignedEth('-100021000000000000'), '-0.100021 ETH');
  assert.equal(formatSignedEth('0'), '0 ETH');
  assert.equal(formatTokenChange({ token: TOKEN, symbol: null, decimals: 6, change: '2500000' }), '+2.5 0x4444…4444');
});

test('review identifies approve zero as a revocation and keeps positive approvals as contract calls', () => {
  const request = { stepIndex: 1, chainId: 11155111, from: ACCOUNT, to: TOKEN, value: '0' };
  const approval = (amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ALICE, amount] });
  assert.deepEqual(describeRequest({ ...request, data: approval(0n) }, null), {
    kind: 'approval_revocation', token: TOKEN, spender: ALICE,
  });
  assert.equal(describeRequest({ ...request, data: approval(1n) }, null).kind, 'contract_call');
  assert.equal(describeRequest({ ...request, value: '1', data: approval(0n) }, null).kind, 'contract_call');
});

test('continuation uses the authenticated execution API and passes only the approval ticket id', async () => {
  let seen: { url: string; init?: RequestInit } | undefined;
  const api = createExecutionApi({
    baseUrl: '/api/execution',
    headers: () => ({ authorization: 'Bearer session-token' }),
    fetch: async (url, init) => {
      seen = { url: String(url), ...(init ? { init } : {}) };
      return Response.json({ status: 'ready', ticketId: 'swap-ticket' });
    },
  });
  assert.deepEqual(await api.continueSwap!('approval-ticket'), { status: 'ready', ticketId: 'swap-ticket' });
  assert.equal(seen?.url, '/api/execution/tickets/approval-ticket/continue-swap');
  assert.equal(seen?.init?.method, 'POST');
  assert.equal(seen?.init?.credentials, 'include');
  assert.equal((seen?.init?.headers as Record<string, string>).authorization, 'Bearer session-token');
  assert.deepEqual(JSON.parse(String(seen?.init?.body)), {});
});

test('swap progress distinguishes approval, preparation failure, review readiness and chain execution', () => {
  assert.equal(swapProgress({ state: 'preparing' }).kind, 'preparing');
  const failure = swapProgress({ state: 'failed', message: 'No funded pool could quote this amount.' });
  assert.equal(failure.kind, 'failed');
  assert.match(failure.message, /No funded pool/);
  const ready = swapProgress({ state: 'ready', ticketId: 'swap', swapStatus: 'awaiting_approval' });
  assert.equal(ready.kind, 'ready');
  assert.match(ready.message, /ready.*sign/);
  assert.equal(swapProgress({ state: 'ready', swapStatus: 'executing' }).kind, 'submitted');
  assert.equal(swapProgress({ state: 'ready', swapStatus: 'succeeded' }).kind, 'succeeded');
  assert.equal(swapProgress({ state: 'ready', swapStatus: 'failed' }).kind, 'failed');
  assert.match(swapProgress({ state: 'ready', swapStatus: 'expired' }).message, /expired/);
});
