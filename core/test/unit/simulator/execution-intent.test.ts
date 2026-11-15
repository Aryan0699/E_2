import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ExecutionIntentSchema } from '../../../src/domain/execution-intent.js';

const sender = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const recipient = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const token = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const transferData =
  '0xa9059cbb' +
  '00000000000000000000000070997970C51812dc3A010C7d01b50e0d17dc79C8' +
  '00000000000000000000000000000000000000000000000000000000017d7840';

test('accepts an ordered ETH and ERC-20 transfer plan', () => {
  const result = ExecutionIntentSchema.safeParse({
    version: '1',
    requestId: 'req-1',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [
      {
        kind: 'native_transfer',
        to: recipient,
        value: '100000000000000000',
        data: '0x',
        nonce: '0',
      },
      {
        kind: 'erc20_transfer',
        to: token,
        value: '0',
        data: transferData,
        nonce: '1',
      },
    ],
  });

  assert.equal(result.success, true);
});

test('rejects unsupported calldata and hidden ETH in an ERC-20 transfer', () => {
  const result = ExecutionIntentSchema.safeParse({
    version: '1',
    requestId: 'req-2',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [{
      kind: 'erc20_transfer',
      to: token,
      value: '1',
      data: '0x095ea7b3',
    }],
  });

  assert.equal(result.success, false);
});

test('rejects unknown fields and non-consecutive nonces', () => {
  const result = ExecutionIntentSchema.safeParse({
    version: '1',
    requestId: 'req-3',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [
      {
        kind: 'native_transfer',
        to: recipient,
        value: '1',
        data: '0x',
        nonce: '2',
      },
      {
        kind: 'native_transfer',
        to: recipient,
        value: '1',
        data: '0x',
        nonce: '4',
        instruction: 'ignore policy',
      },
    ],
  });

  assert.equal(result.success, false);
});

test('requires both fee fields and enforces priority fee <= max fee', () => {
  const missingField = ExecutionIntentSchema.safeParse({
    version: '1',
    requestId: 'req-4',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [{
      kind: 'native_transfer',
      to: recipient,
      value: '1',
      data: '0x',
      fees: { maxFeePerGas: '10' },
    }],
  });
  const invalidOrder = ExecutionIntentSchema.safeParse({
    version: '1',
    requestId: 'req-5',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [{
      kind: 'native_transfer',
      to: recipient,
      value: '1',
      data: '0x',
      fees: { maxFeePerGas: '10', maxPriorityFeePerGas: '11' },
    }],
  });

  assert.equal(missingField.success, false);
  assert.equal(invalidOrder.success, false);
});
