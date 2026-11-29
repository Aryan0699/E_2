import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExecutionIntentSchema, hashExecutionIntent } from '../../../src/domain/execution-intent.js';
import { intentToTransactionRequests } from '../../../src/domain/transaction-request.js';
import { buildStateReadPlan } from '../../../src/simulator/request-adapter.js';
import { toPolicyTask } from '../../../src/orchestrator/adapters/policy-engine.adapter.js';
import { evaluatePrePolicy, parseUserConfigurables } from '../../../src/policy/index.js';
import { ProposeTransactionSchema } from '../../../src/mcp/mcp_tools/propose_transaction.js';
import { classifyRevert } from '../../../src/simulator/eoa/failure-reasons.js';

const account = '0x1111111111111111111111111111111111111111';
const target = '0x2222222222222222222222222222222222222222';
const step = { kind: 'contract_call', to: target, value: '123', data: '0xd0e30db0' };
const raw = { version: '1', requestId: 'contract-call-test', chainId: 11155111,
  account: { type: 'eoa', address: account }, steps: [step] };
const intent = ExecutionIntentSchema.parse(raw);

test('accepts payable, zero-value, short fallback and empty-data calls without weakening transfer schemas', () => {
  for (const data of ['0xd0e30db0', '0x095ea7b3' + '00'.repeat(64), '0x12', '0x']) {
    for (const value of ['0', '123']) {
      assert.equal(ExecutionIntentSchema.safeParse({ ...raw, steps: [{ ...step, data, value }] }).success, true);
    }
  }
  for (const kind of ['native_transfer', 'erc20_transfer']) {
    assert.equal(ExecutionIntentSchema.safeParse({ ...raw, steps: [{ ...step, kind }] }).success, false);
  }
});

test('rejects malformed bytes, negative or unnormalized values and invalid addresses', () => {
  for (const fields of [{ data: '0x123' }, { data: '0xzz' }, { data: '1234' },
    { data: '0x' + '00'.repeat(10_000) }, { value: '-1' }, { value: '01' }, { to: 'not-an-address' }]) {
    assert.equal(ExecutionIntentSchema.safeParse({ ...raw, steps: [{ ...step, ...fields }] }).success, false);
  }
});

test('MCP proposal input exposes contract_call on the existing tool', () => {
  assert.equal(ProposeTransactionSchema.safeParse({ steps: [step] }).success, true);
});

test('preserves target, attached wei and arbitrary calldata for wallet execution and hashing', () => {
  assert.deepEqual(intentToTransactionRequests(intent), [{ stepIndex: 1, chainId: 11155111,
    from: account, to: target, value: step.value, data: step.data }]);
  for (const fields of [{ data: '0x12345678' }, { value: '124' }, { to: account }]) {
    assert.notEqual(hashExecutionIntent(intent), hashExecutionIntent(
      ExecutionIntentSchema.parse({ ...raw, steps: [{ ...step, ...fields }] }),
    ));
  }
});

test('does not try to decode generic calldata or read its target as an ERC-20 token', () => {
  assert.deepEqual(buildStateReadPlan(intent), { account, tokens: [], codeAddresses: [account, target] });
  assert.deepEqual(toPolicyTask(intent, 1), { taskId: 'step-1', kind: 'contract_call', chainId: 11155111,
    account: intent.account, recipient: target, asset: { kind: 'native' }, amount: '123' });
});

const policy = parseUserConfigurables({ version: '1', supportedOperations: ['contract_call'],
  allowedChains: [11155111], maximumTransactionAmounts: [{ chainId: 11155111, asset: 'native', amount: '123' }],
  maximumGasCosts: [], dailySpendingLimits: [], autopay: { enabled: false, maximumTransactionAmount: '0' } });
const request = { requestId: intent.requestId, userId: 'test', walletAddress: account, tasks: [toPolicyTask(intent, 1)] };
const phonebook = { version: '1' as const, blocked: [] };

test('requires explicit contract-call opt-in, including when the legacy operation list is empty', () => {
  for (const supportedOperations of [[], ['native_transfer', 'erc20_transfer']] as const) {
    const result = evaluatePrePolicy(request, { ...policy, supportedOperations }, phonebook);
    assert.equal(result.success, false);
    assert.match(result.reason, /UNSUPPORTED_OPERATION/);
  }
  assert.equal(evaluatePrePolicy(request, policy, phonebook).success, true);
});

test('still enforces chain, blocked direct target and attached ETH limits for contract calls', () => {
  assert.equal(evaluatePrePolicy(request, { ...policy, allowedChains: [1] }, phonebook).success, false);
  assert.match(evaluatePrePolicy(request, policy, { version: '1', blocked: [{ address: target, reason: 'blocked' }] }).reason, /RECIPIENT_BLOCKED/);
  assert.match(evaluatePrePolicy({ ...request, tasks: [{ ...request.tasks[0]!, amount: '124' }] }, policy, phonebook).reason, /TRANSACTION_LIMIT_EXCEEDED/);
});

test('generic contract reverts are not mislabelled as token-transfer failures', () => {
  assert.equal(classifyRevert(new Error('execution reverted: arbitrary text'), 'contract_call'), 'contract_reverted');
});
