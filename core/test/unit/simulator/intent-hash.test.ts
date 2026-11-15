import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ExecutionIntentSchema,
  canonicalizeExecutionIntent,
  hashExecutionIntent,
} from '../../../src/simulator/index.js';

const account = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const recipientA = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const recipientB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

function intent(overrides: Record<string, unknown> = {}) {
  return ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'hash-1',
    chainId: 31337,
    account: { type: 'eoa', address: account },
    steps: [{
      kind: 'native_transfer',
      to: recipientA,
      value: '1000',
      data: '0x',
      gas: '21000',
      fees: { maxFeePerGas: '10', maxPriorityFeePerGas: '2' },
      nonce: '7',
    }],
    ...overrides,
  });
}

test('produces a deterministic domain-separated Keccak-256 intent hash', () => {
  const value = intent();
  const hash = hashExecutionIntent(value);

  assert.match(hash, /^0x[0-9a-f]{64}$/);
  assert.equal(hash, '0xc6f968d545e1d89e6668e65dbc10a85e229dfe0ff7e189be1b1dd624233101cb');
  assert.equal(hashExecutionIntent(value), hash);
  assert.match(canonicalizeExecutionIntent(value), /wallet-agent\.execution-intent\.v1/);
});

test('normalizes address case before hashing', () => {
  const lowerCase = intent({
    account: { type: 'eoa', address: account.toLowerCase() },
    steps: [{
      kind: 'native_transfer',
      to: recipientA.toLowerCase(),
      value: '1000',
      data: '0x',
      gas: '21000',
      fees: { maxFeePerGas: '10', maxPriorityFeePerGas: '2' },
      nonce: '7',
    }],
  });

  assert.equal(hashExecutionIntent(intent()), hashExecutionIntent(lowerCase));
});

test('binds request, chain, ordered steps, amounts, gas, fees and nonce', () => {
  const baseHash = hashExecutionIntent(intent());
  const variants = [
    intent({ requestId: 'hash-2' }),
    intent({ chainId: 1 }),
    intent({ steps: [{
      kind: 'native_transfer',
      to: recipientA,
      value: '1001',
      data: '0x',
      gas: '21000',
      fees: { maxFeePerGas: '10', maxPriorityFeePerGas: '2' },
      nonce: '7',
    }] }),
    intent({ steps: [{
      kind: 'native_transfer',
      to: recipientA,
      value: '1000',
      data: '0x',
      gas: '22000',
      fees: { maxFeePerGas: '11', maxPriorityFeePerGas: '2' },
      nonce: '8',
    }] }),
  ];

  for (const variant of variants) assert.notEqual(hashExecutionIntent(variant), baseHash);

  const ordered = intent({
    steps: [
      { kind: 'native_transfer', to: recipientA, value: '1', data: '0x' },
      { kind: 'native_transfer', to: recipientB, value: '2', data: '0x' },
    ],
  });
  const reversed = intent({
    steps: [
      { kind: 'native_transfer', to: recipientB, value: '2', data: '0x' },
      { kind: 'native_transfer', to: recipientA, value: '1', data: '0x' },
    ],
  });
  assert.notEqual(hashExecutionIntent(ordered), hashExecutionIntent(reversed));
});
