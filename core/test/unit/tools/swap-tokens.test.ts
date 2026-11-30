import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { decodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { configureSwapTokensRuntime, resetSwapTokensRuntimeForTests, swapTokens } from '../../../src/mcp/mcp_tools/swap_tokens.js';
import { lookupToken, SWAP_CONTRACTS } from '../../../src/mcp/mcp_tools/lookup_token.js';
import { parseExecutionIntent } from '../../../src/domain/execution-intent.js';
import { analyzeTaggedCall } from '../../../src/policy/tagged-call.js';
import { buildStateReadPlan } from '../../../src/simulator/request-adapter.js';

const owner = '0x1111111111111111111111111111111111111111';
const input = { tokenIn: 'USDC', tokenOut: 'LINK', amountIn: '1', slippageBps: 50 };
const abi = parseAbi(['function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)']);
afterEach(resetSwapTokensRuntimeForTests);
function configure(options: { allowance?: bigint; balance?: bigint; quote?: bigint; chainId?: number; rpcChain?: number; pools?: boolean } = {}) {
  const reads: Array<Record<string, any>> = [];
  const chainId = options.chainId ?? 11155111;
  configureSwapTokensRuntime({ getAccount: () => ({ type: 'eoa', address: owner }), getChainId: () => chainId,
    getRpcUrl: () => 'http://unused.invalid', clientFor: () => ({
      getChainId: async () => options.rpcChain ?? chainId, getBlockNumber: async () => 123n,
      getBalance: async () => options.balance ?? 10n ** 18n,
      readContract: async (request: Record<string, any>) => {
        reads.push(request);
        if (request.functionName === 'balanceOf') return options.balance ?? 10n ** 18n;
        if (request.functionName === 'allowance') return options.allowance ?? 0n;
        return options.pools === false ? '0x0000000000000000000000000000000000000000' : owner;
      },
      simulateContract: async (request: Record<string, any>) => { reads.push(request); return { result: [options.quote ?? 10000n, 0n, 0, 50000n] }; },
    }) as never });
  return reads;
}
test('quotes one pinned block, builds exact approval and swap, and never creates a ticket', async () => {
  const reads = configure();
  const result = await swapTokens(input);
  assert.equal('ticketId' in result, false);
  assert.equal(result.steps.length, 2);
  const approval = decodeFunctionData({ abi: erc20Abi, data: result.steps[0]!.data as `0x${string}` });
  assert.equal(approval.functionName, 'approve');
  assert.equal(approval.args?.[1], 1000000n);
  const swap = decodeFunctionData({ abi, data: result.steps[1]!.data as `0x${string}` }).args[0];
  assert.equal(swap.amountIn, 1000000n);
  assert.equal(swap.amountOutMinimum, 9950n);
  assert.equal(swap.recipient.toLowerCase(), owner);
  assert.deepEqual(result.steps[1]!.dependsOn, [1]);
  assert.ok(reads.every((read) => read.blockNumber === 123n));
  assert.equal(result.quote.slippageBps, 50);
  const intent = parseExecutionIntent({ version: '1', requestId: 'r', chainId: 11155111, account: { type: 'eoa', address: owner }, steps: result.steps });
  assert.deepEqual(new Set(buildStateReadPlan(intent).tokens), new Set([lookupToken('USDC', 11155111).address.toLowerCase(), lookupToken('LINK', 11155111).address.toLowerCase()]));
});
test('sufficient allowance omits approval; native input never requests approval or double-counts WETH', async () => {
  configure({ allowance: 1000000n });
  assert.equal((await swapTokens(input)).steps.length, 1);
  configure();
  const result = await swapTokens({ ...input, tokenIn: 'ETH', amountIn: '0.1' });
  assert.equal(result.steps.length, 1);
  const step = result.steps[0]!;
  assert.equal(step.value, '100000000000000000');
  assert.equal(step.kind, 'contract_call');
  if (step.kind === 'contract_call') assert.deepEqual(analyzeTaggedCall(step).spending, []);
});
test('USDT zero reset and exact approval precede the dependent swap', async () => {
  configure({ chainId: 1, allowance: 1n });
  const result = await swapTokens({ ...input, tokenIn: 'USDT' });
  assert.equal(result.steps.length, 3);
  assert.deepEqual(result.steps.map((s) => s.dependsOn), [undefined, [1], [2]]);
  assert.equal(decodeFunctionData({ abi: erc20Abi, data: result.steps[0]!.data as `0x${string}` }).args?.[1], 0n);
});
test('rejects excess precision instead of rounding, bad pairs, insufficient funds, wrong RPC and missing liquidity', async () => {
  configure();
  for (const patch of [{ amountIn: '0.0000001' }, { amountIn: '0' }, { amountIn: '1e3' }, { tokenOut: 'ETH' }, { tokenOut: 'USDC' }, { slippageBps: 501 }]) {
    await assert.rejects(swapTokens({ ...input, ...patch }), { code: 'INVALID_INPUT' });
  }
  configure({ balance: 0n });
  await assert.rejects(swapTokens(input), { code: 'INSUFFICIENT_FUNDS' });
  configure({ rpcChain: 1 });
  await assert.rejects(swapTokens(input), { code: 'UPSTREAM_ERROR' });
  configure({ pools: false });
  await assert.rejects(swapTokens(input), { code: 'UPSTREAM_ERROR' });
  assert.ok(SWAP_CONTRACTS.length > 0);
});
