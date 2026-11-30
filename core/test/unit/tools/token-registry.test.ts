// The lookup_token registry: valid checksummed addresses, per-chain lookup, no guessing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getAddress } from 'viem';

import { lookupToken, lookupTokenMcp, SWAP_CONTRACTS, TOKENS } from '../../../src/mcp/mcp_tools/lookup_token.js';
import { ToolError } from '../../../src/mcp/utils/errors.js';

test('every registry address is EIP-55 and unique per chain', () => {
  for (const t of TOKENS) assert.equal(getAddress(t.address), t.address, `${t.symbol}@${t.chainId}`);
  const keys = TOKENS.map((t) => `${t.symbol}@${t.chainId}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('looks up by symbol (case-insensitive) and chain', () => {
  const usdc = lookupToken(' usdc ', 1);
  assert.equal(usdc.address, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');
  assert.equal(usdc.decimals, 6);
  assert.notEqual(lookupToken('USDC', 11155111).address, usdc.address);
  assert.equal(lookupToken('USDC', 11155111).address, '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238');
});

test('unknown token or chain → ASSET_NOT_FOUND, never a guess', () => {
  for (const [s, c] of [['PEPE', 1], ['USDC', 137]] as const) {
    assert.throws(() => lookupToken(s, c), (e) => e instanceof ToolError && e.code === 'ASSET_NOT_FOUND' && /Do not guess/.test(e.hint ?? ''));
  }
});

test('looks up checksummed swap contracts without token decimals', async () => {
  for (const contract of SWAP_CONTRACTS) {
    assert.equal(getAddress(contract.address), contract.address);
    const result = await lookupTokenMcp({ symbol: contract.symbol.toLowerCase(), chain_id: contract.chainId });
    assert.equal(result.address, contract.address);
    assert.equal(result.chain_id, contract.chainId);
    assert.equal('decimals' in result, false);
  }
});
