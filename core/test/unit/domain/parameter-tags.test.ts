import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSmartTxn } from '../../../src/mcp/mcp_tools/build_smart_txn.js';
import { decodeAnnotatedCall } from '../../../src/domain/call-annotations.js';
import { ExecutionIntentSchema, hashExecutionIntent } from '../../../src/domain/execution-intent.js';
import { analyzeTaggedCall } from '../../../src/policy/tagged-call.js';
import { evaluatePrePolicy, evaluateBatchLimits, parseUserConfigurables } from '../../../src/policy/index.js';
import { createPolicyEngineAdapter, toPolicyRequest } from '../../../src/orchestrator/adapters/policy-engine.adapter.js';
import { ProposeTransactionSchema, buildProposedIntent } from '../../../src/mcp/mcp_tools/propose_transaction.js';

const account = '0x1111111111111111111111111111111111111111';
const token = '0x2222222222222222222222222222222222222222';
const recipient = '0x3333333333333333333333333333333333333333';
const router = '0x4444444444444444444444444444444444444444';
const context = { userId: 'u', walletId: account, sessionId: 's', source: 'USER' as const };
const phonebook = { version: '1' as const, blocked: [] };
const policy = parseUserConfigurables({ version: '1', supportedOperations: ['contract_call'], allowedChains: [1],
  maximumTransactionAmounts: [{ chainId: 1, asset: token, amount: '100' }], maximumGasCosts: [], dailySpendingLimits: [],
  autopay: { enabled: false, maximumTransactionAmount: '0' } });
const base = { to: token, value: null, output_types: null };
async function transfer(amount = '101') {
  return buildSmartTxn({ ...base, function_name: 'transfer', input_types: ['address', 'uint256'],
    parameters: [recipient, amount], parameter_tags: ['recipient_address', 'amount_transferred'] });
}
function intent(built: Awaited<ReturnType<typeof buildSmartTxn>>) {
  return ExecutionIntentSchema.parse({ version: '1', requestId: 'tags-test', chainId: 1,
    account: { type: 'eoa', address: account }, steps: [{ kind: 'contract_call', ...built, value: BigInt(built.value).toString() }] });
}

test('tags survive builder -> existing proposal -> resolved intent, and check exact calldata values', async () => {
  const built = await transfer();
  const proposed = await buildProposedIntent(ProposeTransactionSchema.parse({ chainId: 1, account: { type: 'eoa', address: account },
    steps: [{ kind: 'contract_call', ...built, value: '0' }] }), {});
  const parsed = ExecutionIntentSchema.parse(proposed);
  const request = toPolicyRequest(parsed, context, [1]);
  assert.deepEqual(request.tasks[0]?.additionalRecipients, [recipient]);
  assert.deepEqual(request.tasks[0]?.additionalSpending, [{ asset: { kind: 'erc20', token }, amount: '101' }]);
  assert.match(evaluatePrePolicy(request, policy, phonebook).reason, /TRANSACTION_LIMIT_EXCEEDED/);
  assert.match(evaluatePrePolicy(request, { ...policy, maximumTransactionAmounts: [] }, {
    version: '1', blocked: [{ address: recipient, reason: 'test' }],
  }).reason, /RECIPIENT_BLOCKED/);
});

test('actual maximum-spend input with explicit token is checked; output minimum tagged other is not spending', async () => {
  const built = await buildSmartTxn({ ...base, to: router, function_name: 'buy',
    input_types: ['address', 'address', 'uint256', 'uint256'], parameters: [token, recipient, '101', '999999999'],
    parameter_tags: ['asset_address', 'recipient_address', 'maximum_amount_transferred', 'other'] });
  const request = toPolicyRequest(intent(built), context, [1]);
  assert.match(evaluatePrePolicy(request, policy, phonebook).reason, /TRANSACTION_LIMIT_EXCEEDED/);
  assert.equal(evaluatePrePolicy(request, { ...policy, maximumTransactionAmounts: [{ chainId: 1, asset: token, amount: '101' }] }, phonebook).success, true);
});

test('tagged amounts participate in prompt, rolling wallet and across-wallet limits', async () => {
  const request = toPolicyRequest(intent(await transfer('60')), context, [1]);
  const limit = [{ chainId: 1, asset: token, amount: '100' }];
  const history = { sumSince: () => 50n, sumAcrossWalletsSince: () => 50n };
  assert.match(evaluateBatchLimits({ ...request, tasks: [...request.tasks, ...request.tasks] }, { ...policy, maximumPromptAmounts: limit }).reason, /PROMPT_AMOUNT_LIMIT_EXCEEDED/);
  assert.match(evaluateBatchLimits(request, { ...policy, dailySpendingLimits: limit }, history).reason, /DAILY_SPENDING_LIMIT_EXCEEDED/);
  assert.match(evaluateBatchLimits(request, { ...policy, monthlySpendingLimits: limit }, history).reason, /MONTHLY_SPENDING_LIMIT_EXCEEDED/);
  assert.match(evaluateBatchLimits(request, policy, history, undefined, { version: '1', dailyTransLimitAcrossWallets: limit, monthlyTransLimitAcrossWallets: [] }).reason, /DAILY_ACROSS_WALLETS_LIMIT_EXCEEDED/);
  assert.match(evaluateBatchLimits(request, policy, history, undefined, { version: '1', dailyTransLimitAcrossWallets: [], monthlyTransLimitAcrossWallets: limit }).reason, /MONTHLY_ACROSS_WALLETS_LIMIT_EXCEEDED/);
});

test('unsupported roles log not_evaluated without arguments and allow continuation', async () => {
  const built = await buildSmartTxn({ ...base, function_name: 'configure', input_types: ['uint256'], parameters: ['987654321'], parameter_tags: ['deadline'] });
  const parsed = intent(built);
  const records: unknown[] = [];
  const adapter = createPolicyEngineAdapter({ user: policy, phoneBook: phonebook, onNotEvaluated: (record) => records.push(record) });
  assert.equal((await adapter.evaluatePreBatch!(parsed, context)).allowed, true);
  assert.equal((await adapter.evaluatePreSimulation({ resolvedIntent: parsed, stepIndex: 1 }, context)).allowed, true);
  assert.equal(records.length, 3, 'logging is deduplicated across batch and step checks');
  assert.match(JSON.stringify(records), /not_evaluated/);
  assert.ok(!JSON.stringify(records).includes('987654321'));
  assert.ok(!JSON.stringify(records).includes(token));
});

test('missing asset or multiple amounts are skipped rather than guessed; recipient blocking still applies', async () => {
  for (const extra of [false, true]) {
    const built = await buildSmartTxn({ ...base, function_name: 'sendSomething', input_types: ['address', 'uint256', ...(extra ? ['uint256'] : [])],
      parameters: [recipient, '101', ...(extra ? ['99'] : [])],
      parameter_tags: ['recipient_address', 'amount_transferred', ...(extra ? ['maximum_amount_transferred'] : [])] });
    const parsed = intent(built);
    const step = parsed.steps[0]!;
    if (step.kind !== 'contract_call') throw new Error('wrong kind');
    const analysis = analyzeTaggedCall(step);
    assert.equal(analysis.spending.length, 0);
    assert.ok(analysis.skipped.some((s) => s.reason === (extra ? 'ambiguous_amounts' : 'asset_unknown')));
    assert.equal(evaluatePrePolicy(toPolicyRequest(parsed, context, [1]), policy, phonebook).success, true);
    assert.match(evaluatePrePolicy(toPolicyRequest(parsed, context, [1]), policy, { version: '1', blocked: [{ address: recipient, reason: 'blocked' }] }).reason, /RECIPIENT_BLOCKED/);
  }
});

test('approval roles are not charged as transfers', async () => {
  const built = await buildSmartTxn({ ...base, function_name: 'approve', input_types: ['address', 'uint256'], parameters: [recipient, '999999999'], parameter_tags: ['spender_address', 'approval_amount'] });
  const parsed = intent(built);
  assert.equal(toPolicyRequest(parsed, context, [1]).tasks[0]?.additionalSpending, undefined);
});

test('rejects misaligned tags, invalid known tag types and signature/calldata mismatch', async () => {
  await assert.rejects(buildSmartTxn({ ...base, function_name: 'f', input_types: ['uint256'], parameters: ['1'], parameter_tags: [] }));
  await assert.rejects(buildSmartTxn({ ...base, function_name: 'f', input_types: ['uint256'], parameters: ['1'], parameter_tags: ['recipient_address'] }));
  const built = await transfer();
  assert.throws(() => intent({ ...built, call: { ...built.call, function_name: 'approve' } }));
  assert.throws(() => intent({ ...built, data: built.data + '00' }));
  const changed = intent({ ...built, call: { ...built.call, parameter_tags: ['recipient_address', 'other'] } });
  assert.notEqual(hashExecutionIntent(intent(built)), hashExecutionIntent(changed));
});

test('supports tuples and nested arrays; rejects unsafe numeric array literals instead of rounding', async () => {
  const built = await buildSmartTxn({ ...base, function_name: 'setPair', input_types: ['(address,uint256)'], parameters: [JSON.stringify([recipient, '9007199254740993'])], parameter_tags: ['other'] });
  assert.deepEqual(decodeAnnotatedCall(built.call, built.data), [[recipient, 9007199254740993n]]);
  const array = { ...base, function_name: 'setValues', input_types: ['uint256[][]'], parameter_tags: ['other'] };
  await assert.rejects(buildSmartTxn({ ...array, parameters: ['[[9007199254740993]]'] }));
  const exact = await buildSmartTxn({ ...array, parameters: ['[["9007199254740993"]]'] });
  assert.deepEqual(decodeAnnotatedCall(exact.call, exact.data), [[[9007199254740993n]]]);
});
