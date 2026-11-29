import assert from 'node:assert/strict';
import test from 'node:test';
import { SwapTokensSchema } from '../../../src/mcp/mcp_tools/swap_tokens.js';

test('swap schema accepts symbols and decimal-string amounts with default slippage', () => {
  assert.deepEqual(SwapTokensSchema.parse({ tokenIn: 'ETH', tokenOut: 'USDC', amountIn: '0.25' }), {
    tokenIn: 'ETH', tokenOut: 'USDC', amountIn: '0.25', slippageBps: 50,
  });
});

test('swap schema rejects arbitrary addresses/calldata and excessive slippage', () => {
  assert.equal(SwapTokensSchema.safeParse({ tokenIn: '0x0000000000000000000000000000000000000001', tokenOut: 'USDC', amountIn: '1' }).success, false);
  assert.equal(SwapTokensSchema.safeParse({ tokenIn: 'ETH', tokenOut: 'USDC', amountIn: '1', data: '0x1234' }).success, false);
  assert.equal(SwapTokensSchema.safeParse({ tokenIn: 'ETH', tokenOut: 'USDC', amountIn: '1', slippageBps: 501 }).success, false);
});
