import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  TransactionRequestSchema,
  intentToTransactionRequests,
} from '../../../src/domain/transaction-request.js';
import { parseExecutionIntent } from '../../../src/simulator/index.js';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const RECIPIENT = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x3333333333333333333333333333333333333333';
const TRANSFER_DATA = `0xa9059cbb${RECIPIENT.slice(2).padStart(64, '0')}${(500n).toString(16).padStart(64, '0')}`;

const base = { version: '1', requestId: 'req-1', chainId: 8453, account: { type: 'eoa', address: ACCOUNT } };

test('each step becomes one request, in order, from the intent account on the intent chain', () => {
  const intent = parseExecutionIntent({
    ...base,
    steps: [
      { kind: 'native_transfer', to: RECIPIENT, value: '1000', data: '0x' },
      { kind: 'erc20_transfer', to: TOKEN, value: '0', data: TRANSFER_DATA },
    ],
  });
  assert.deepEqual(intentToTransactionRequests(intent), [
    { stepIndex: 1, chainId: 8453, from: ACCOUNT, to: RECIPIENT, value: '1000', data: '0x' },
    { stepIndex: 2, chainId: 8453, from: ACCOUNT, to: TOKEN, value: '0', data: TRANSFER_DATA },
  ]);
});

test('gas, nonce and fees are carried only when the intent fixes them', () => {
  const intent = parseExecutionIntent({
    ...base,
    steps: [
      {
        kind: 'native_transfer',
        to: RECIPIENT,
        value: '1',
        data: '0x',
        gas: '21000',
        nonce: '7',
        fees: { maxFeePerGas: '30', maxPriorityFeePerGas: '2' },
      },
      {
        kind: 'native_transfer',
        to: RECIPIENT,
        value: '2',
        data: '0x',
        nonce: '8',
      },
    ],
  });
  const [first, second] = intentToTransactionRequests(intent);
  assert.deepEqual(first, {
    stepIndex: 1, chainId: 8453, from: ACCOUNT, to: RECIPIENT, value: '1', data: '0x',
    gas: '21000', nonce: '7', maxFeePerGas: '30', maxPriorityFeePerGas: '2',
  });
  assert.deepEqual(Object.keys(second ?? {}).sort(), ['chainId', 'data', 'from', 'nonce', 'stepIndex', 'to', 'value']);
});

test('requests are plain JSON and round-trip through the schema', () => {
  const intent = parseExecutionIntent({
    ...base,
    steps: [{ kind: 'native_transfer', to: RECIPIENT, value: '123456789012345678901234567890', data: '0x' }],
  });
  const requests = intentToTransactionRequests(intent);
  const roundTripped = JSON.parse(JSON.stringify(requests)) as unknown[];
  assert.deepEqual(roundTripped.map((request) => TransactionRequestSchema.parse(request)), requests);
});

test('the schema rejects unknown fields and malformed values', () => {
  const valid = { stepIndex: 1, chainId: 1, from: ACCOUNT, to: RECIPIENT, value: '0', data: '0x' };
  assert.doesNotThrow(() => TransactionRequestSchema.parse(valid));
  assert.throws(() => TransactionRequestSchema.parse({ ...valid, signature: '0x' }));
  assert.throws(() => TransactionRequestSchema.parse({ ...valid, value: '0x10' }));
  assert.throws(() => TransactionRequestSchema.parse({ ...valid, data: '0xabc' }));
  assert.throws(() => TransactionRequestSchema.parse({ ...valid, stepIndex: 0 }));
});

test('large batches retain every transaction and backward dependency above ten; unsafe indexes remain invalid', () => {
  const steps = Array.from({ length: 120 }, (_, i) => ({ kind: 'native_transfer', to: RECIPIENT, value: '1', data: '0x',
    ...(i > 0 ? { dependsOn: [i] } : {}) }));
  const intent = parseExecutionIntent({ ...base, steps });
  const requests = intentToTransactionRequests(intent);
  assert.equal(requests.length, 120);
  assert.deepEqual(requests[119]?.dependsOn, [119]);
  assert.throws(() => parseExecutionIntent({ ...base, steps: steps.map((s, i) => i === 119 ? { ...s, dependsOn: [120] } : s) }));
  assert.throws(() => TransactionRequestSchema.parse({ ...requests[0], stepIndex: Number.MAX_SAFE_INTEGER + 1 }));
});
