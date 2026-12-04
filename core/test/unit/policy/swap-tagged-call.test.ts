import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFunctionData, parseAbi } from 'viem';
import { analyzeTaggedCall } from '../../../src/policy/tagged-call.js';
import { evaluatePrePolicy, evaluateBatchLimits, type PolicyRequest, type UserConfigurables } from '../../../src/policy/index.js';

const router = '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45';
const tokenIn = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const tokenOut = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';

test('exact approval plus swap counts token spending once, while the approval still obeys the per-transaction cap', () => {
  const grant = { asset: { kind: 'erc20' as const, token: tokenIn }, amount: '100' };
  const base = { kind: 'contract_call' as const, chainId: 1, account: { type: 'eoa' as const, address: router }, recipient: router, asset: { kind: 'native' as const }, amount: '0' };
  const request: PolicyRequest = { requestId: 'r', userId: 'u', walletAddress: router, tasks: [
    { ...base, taskId: 'approval', approvals: [grant] }, { ...base, taskId: 'swap', additionalSpending: [grant] },
  ] };
  const user: UserConfigurables = { version: '1', supportedOperations: ['contract_call'], allowedChains: [1],
    maximumTransactionAmounts: [{ chainId: 1, asset: tokenIn, amount: '100' }],
    maximumPromptAmounts: [{ chainId: 1, asset: tokenIn, amount: '100' }], maximumGasCosts: [], dailySpendingLimits: [],
    autopay: { enabled: false, maximumTransactionAmount: '0' } };
  assert.equal(evaluatePrePolicy(request, user, { version: '1', blocked: [] }).success, true);
  assert.equal(evaluateBatchLimits(request, user).success, true);
  assert.equal(evaluatePrePolicy({ ...request, tasks: [{ ...request.tasks[0]!, approvals: [{ ...grant, amount: '101' }] }] }, user, { version: '1', blocked: [] }).success, true);
  assert.equal(evaluateBatchLimits({ ...request, tasks: [request.tasks[0]!, { ...request.tasks[1]!, additionalSpending: [{ ...grant, amount: '101' }] }] }, user).success, false);
});

test('swap exactInputSingle extracts tokenIn and amountIn from canonical tuple calldata', () => {
  const data = encodeFunctionData({
    abi: parseAbi(['function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160) params) payable returns (uint256)']),
    functionName: 'exactInputSingle',
    args: [[tokenIn, tokenOut, 3000, router, 12_500_000n, 1n, 0n]],
  });
  const analysis = analyzeTaggedCall({
    kind: 'contract_call', to: router, value: '0', data,
    call: { function_name: 'exactInputSingle', input_types: ['(address,address,uint24,address,uint256,uint256,uint160)'], parameter_tags: ['swap_exact_input_single'] },
  });
  assert.deepEqual(analysis.spending, [{ asset: { kind: 'erc20', token: tokenIn.toLowerCase() }, amount: '12500000' }]);
});

test('approve exposes a separate allowance cap, without counting it as transferred tokens', () => {
  const data = encodeFunctionData({
    abi: parseAbi(['function approve(address spender,uint256 amount) returns (bool)']),
    functionName: 'approve',
    args: [router, 42_000n],
  });
  const analysis = analyzeTaggedCall({
    kind: 'contract_call', to: tokenIn, value: '0', data,
    call: { function_name: 'approve', input_types: ['address', 'uint256'], parameter_tags: ['spender_address', 'approval_amount'] },
  });
  assert.deepEqual(analysis.spending, []);
  assert.deepEqual(analysis.approvals, [{ asset: { kind: 'erc20', token: tokenIn.toLowerCase() }, amount: '42000' }]);
});

test('native ETH swap is counted as native msg.value, not as WETH spending', () => {
  const data = encodeFunctionData({
    abi: parseAbi(['function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160) params) payable returns (uint256)']),
    functionName: 'exactInputSingle',
    args: [[tokenIn, tokenOut, 3000, router, 1_000_000_000_000_000_000n, 1n, 0n]],
  });
  const analysis = analyzeTaggedCall({
    kind: 'contract_call', to: router, value: '1000000000000000000', data,
    call: { function_name: 'exactInputSingle', input_types: ['(address,address,uint24,address,uint256,uint256,uint160)'], parameter_tags: ['swap_exact_input_single'] },
  });
  assert.deepEqual(analysis.spending, []);
});

test('revoking an allowance is accepted without counting a permission removal as token spending', () => {
  const data = encodeFunctionData({
    abi: parseAbi(['function approve(address spender,uint256 amount) returns (bool)']),
    functionName: 'approve',
    args: [router, 0n],
  });
  const analysis = analyzeTaggedCall({
    kind: 'contract_call', to: tokenIn, value: '0', data,
    call: { function_name: 'approve', input_types: ['address', 'uint256'], parameter_tags: ['spender_address', 'approval_amount'] },
  });
  assert.deepEqual(analysis, { recipients: [], spending: [], skipped: [] });
});
