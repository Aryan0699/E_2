import assert from 'node:assert/strict';
import { test } from 'node:test';

import { encodeFunctionData, erc20Abi } from 'viem';

import { ExecutionApiNetworkError, createExecutionApi } from '../src/execution/api.js';
import { SseParser, openTicketStream } from '../src/execution/events.js';
import { describeRequest, formatSignedEth, formatTokenChange, toSendParameters } from '../src/execution/transaction.js';
import type { SimulationSummary, TicketUpdate, TransactionRequest } from '../src/execution/types.js';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x4444444444444444444444444444444444444444';
const ALICE = '0x2222222222222222222222222222222222222222';

// --- SSE ---------------------------------------------------------------------------------------------------------

test('the SSE parser handles split chunks, CRLF, comments, multi-line data and retry', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push('retry: 2500\n\n: ping\n\nevent: tic'), []);
  assert.equal(parser.retryMs, 2500);
  assert.deepEqual(parser.push('ket\r\ndata: {"a":\r\ndata: 1}\r\n\r\n'), [{ event: 'ticket', data: '{"a":\n1}' }]);
  assert.deepEqual(parser.push('data: plain\n\n'), [{ event: 'message', data: 'plain' }]);
});

function sseResponse(chunks: string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

const event = (status: string, executedSteps = 0) =>
  `event: ticket\ndata: ${JSON.stringify({ ticket: { id: 't', status, executedSteps }, steps: [] })}\n\n`;

test('the ticket stream reconnects after a drop and stops at a final state', async () => {
  const responses = [sseResponse([event('approved')]), sseResponse([event('executing', 1), event('succeeded', 2)])];
  const requests: RequestInit[] = [];
  const updates: TicketUpdate[] = [];
  await new Promise<void>((resolve) => {
    openTicketStream({
      url: '/events',
      headers: { 'x-dev-user': 'u' },
      retryMs: 1,
      fetch: async (_url, init) => {
        requests.push(init ?? {});
        const next = responses.shift();
        if (!next) throw new Error('should have stopped');
        return next;
      },
      onUpdate: (update) => {
        updates.push(update);
        if (update.ticket.status === 'succeeded') setTimeout(resolve, 20);
      },
    });
  });
  assert.deepEqual(updates.map((u) => u.ticket.status), ['approved', 'executing', 'succeeded']);
  assert.equal(requests.length, 2, 'one reconnect, then stopped');
  assert.equal((requests[0]?.headers as Record<string, string>)['x-dev-user'], 'u');
  assert.equal(requests[0]?.credentials, 'include');
});

test('the ticket stream stops when the server refuses it', async () => {
  let calls = 0;
  const status = await new Promise<number>((resolve) => {
    openTicketStream({
      url: '/events',
      retryMs: 1,
      fetch: async () => {
        calls += 1;
        return new Response('{"ok":false}', { status: 404 });
      },
      onUpdate: () => undefined,
      onRefused: resolve,
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(status, 404);
  assert.equal(calls, 1);
});

// --- API client --------------------------------------------------------------------------------------------------

test('the API client sends JSON with credentials and the configured headers, and returns the server answer', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const api = createExecutionApi({
    baseUrl: '/api/execution/',
    headers: () => ({ 'x-dev-user': 'dev-user' }),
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
  assert.equal(headers['x-dev-user'], 'dev-user');
  assert.deepEqual(JSON.parse(String(seen[0]?.init.body)), { txHash: `0x${'12'.repeat(32)}` });
  assert.equal(api.eventsUrl('t1'), '/api/execution/tickets/t1/events');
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
