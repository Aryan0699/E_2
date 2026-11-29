import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeAbiParameters, keccak256, toHex, type Address, type Hex } from 'viem';

import {
  ExecutionIntentSchema,
  buildEoaSimulationReport,
  decodeTransferLogs,
  discoverUnnamedTokens,
  type CodeKind,
  type EoaExecutionResult,
  type ExecutionIntent,
  type ObservedAccountState,
  type ObservedTokenState,
  type TokenTransfer,
} from '../../../src/simulator/index.js';

// One ERC-20 step: the account sends 100 units of TOKEN to BOB. Gas: 50_000 * 2 = 100_000 wei.
const ACCOUNT = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266' as Address;
const BOB = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc' as Address;
const TOKEN = '0x5fbdb2315678afecb367f032d93f642f64180aa3' as Address;
const GIFT = '0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9' as Address;
const DEAD = '0x000000000000000000000000000000000000dead' as Address;
const GAS_COST = 100_000n;

function transferData(to: Address, amount: bigint): Hex {
  return `0xa9059cbb${to.slice(2).padStart(64, '0')}${amount.toString(16).padStart(64, '0')}` as Hex;
}

function intentTo(recipient: Address = BOB): ExecutionIntent {
  return ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'notices-1',
    chainId: 31337,
    account: { type: 'eoa', address: ACCOUNT },
    steps: [{ kind: 'erc20_transfer', to: TOKEN, value: '0', data: transferData(recipient, 100n) }],
  });
}

function execution(transfers: readonly TokenTransfer[]): EoaExecutionResult {
  return {
    steps: [{
      index: 1,
      kind: 'erc20_transfer',
      status: 'success',
      reasonCode: null,
      gasUsed: 50_000n,
      effectiveGasPrice: 2n,
      gasLimit: 60_000n,
      maxFeePerGas: 3n,
      maxPriorityFeePerGas: 1n,
      transfers,
      durationMs: 1,
    }],
  };
}

function tokenState(token: Address, balance: bigint | null, extra: Partial<ObservedTokenState> = {}): ObservedTokenState {
  return { token, balance, symbol: 'TUSD', symbolHidden: false, decimals: 6, ...extra };
}

function state(
  blockNumber: bigint,
  native: bigint,
  tokens: readonly ObservedTokenState[],
  code: Readonly<Record<string, CodeKind>> = {},
): ObservedAccountState {
  return {
    blockNumber,
    account: ACCOUNT,
    nativeBalance: native,
    nonce: 0,
    tokens,
    code: [
      { address: ACCOUNT, kind: 'none' },
      { address: TOKEN, kind: code[TOKEN] ?? 'contract' },
      { address: BOB, kind: code[BOB] ?? 'none' },
    ],
  };
}

const sent = (from: Address, to: Address, value: bigint, token: Address = TOKEN): TokenTransfer => ({ token, from, to, value });

function report(input: {
  intent?: ExecutionIntent;
  before: ObservedAccountState;
  after: ObservedAccountState;
  transfers: readonly TokenTransfer[];
}) {
  return buildEoaSimulationReport({
    simulationId: 'sim-notices',
    intent: input.intent ?? intentTo(),
    baseFeePerGas: 1n,
    before: input.before,
    after: input.after,
    execution: execution(input.transfers),
    stateRestored: true,
    durationMs: 1,
  });
}

test('normal token: no notices and balances explained', () => {
  const result = report({
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n)]),
    after: state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, 400n)]),
    transfers: [sent(ACCOUNT, BOB, 100n)],
  });
  assert.deepEqual(result.notices, []);
  assert.equal(result.checks.balanceChangesExplained, true);
});

test('FeeToken: the account looks normal; only events show the recipient gets less', () => {
  const result = report({
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n)]),
    after: state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, 400n)]),
    transfers: [sent(ACCOUNT, BOB, 99n), sent(ACCOUNT, DEAD, 1n)],
  });
  assert.deepEqual(result.notices, ['recipient_receives_less']);
  assert.equal(result.checks.balanceChangesExplained, true);
});

test('EvilToken: the account loses more than the step sends', () => {
  const result = report({
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n)]),
    after: state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, 399n)]),
    transfers: [sent(ACCOUNT, BOB, 100n), sent(ACCOUNT, DEAD, 1n)],
  });
  assert.deepEqual(result.notices, ['balance_changes_unexplained', 'unexpected_token_change']);
  assert.equal(result.checks.balanceChangesExplained, false);
});

test('LiarToken: the event claims a transfer but the balance does not move', () => {
  const result = report({
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n)]),
    after: state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, 500n)]),
    transfers: [sent(ACCOUNT, BOB, 100n)],
  });
  assert.deepEqual(result.notices, [
    'balance_changes_unexplained',
    'unexpected_token_change',
    'events_disagree_with_balance',
  ]);
});

test('SpamToken: a token no step names changes the account balance', () => {
  const result = report({
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n), tokenState(GIFT, 0n, { symbol: 'GIFT' })]),
    after: state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, 400n), tokenState(GIFT, 1n, { symbol: 'GIFT' })]),
    transfers: [sent(ACCOUNT, BOB, 100n), sent(TOKEN, ACCOUNT, 1n, GIFT)],
  });
  assert.deepEqual(result.notices, ['balance_changes_unexplained', 'unexpected_token']);
  assert.equal(result.accountState.tokens.length, 2);
});

test('two different token contracts with the same symbol are flagged', () => {
  const result = report({
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n), tokenState(GIFT, 0n)]),
    after: state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, 400n), tokenState(GIFT, 1n)]),
    transfers: [sent(ACCOUNT, BOB, 100n), sent(TOKEN, ACCOUNT, 1n, GIFT)],
  });
  assert.ok(result.notices.includes('duplicate_symbol'));
});

test('BadSymbolToken: an instruction-text symbol is dropped and flagged', () => {
  const hidden = { symbol: null, symbolHidden: true };
  const result = report({
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n, hidden)]),
    after: state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, 400n, hidden)]),
    transfers: [sent(ACCOUNT, BOB, 100n)],
  });
  assert.deepEqual(result.notices, ['symbol_hidden']);
  assert.equal(result.accountState.tokens[0]?.symbol, null);
});

test('a token address with no code: nothing moves and it is flagged', () => {
  const result = report({
    before: state(1n, 1_000_000n, [tokenState(TOKEN, null)], { [TOKEN]: 'none' }),
    after: state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, null)], { [TOKEN]: 'none' }),
    transfers: [],
  });
  assert.deepEqual(result.notices, [
    'token_balance_unavailable',
    'balance_changes_unexplained',
    'token_not_contract',
  ]);
});

test('recipient kinds: contract, EIP-7702 delegated wallet, and the account itself', () => {
  const base = {
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n)]),
    transfers: [sent(ACCOUNT, BOB, 100n)],
  };
  const afterState = (code: Record<string, CodeKind>) => state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, 400n)], code);

  const toContract = report({ ...base, before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n)], { [BOB]: 'contract' }), after: afterState({}) });
  assert.ok(toContract.notices.includes('recipient_is_contract'));

  const toDelegated = report({ ...base, before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n)], { [BOB]: 'delegated' }), after: afterState({}) });
  assert.ok(toDelegated.notices.includes('recipient_is_delegated'));

  const toSelf = report({
    intent: intentTo(ACCOUNT),
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n)]),
    after: state(2n, 1_000_000n - GAS_COST, [tokenState(TOKEN, 500n)]),
    transfers: [sent(ACCOUNT, ACCOUNT, 100n)],
  });
  assert.deepEqual(toSelf.notices, ['recipient_is_self']);
});

test('ETH that moves more than the sent amount plus gas is flagged', () => {
  const result = report({
    before: state(1n, 1_000_000n, [tokenState(TOKEN, 500n)]),
    after: state(2n, 1_000_000n - GAS_COST - 7n, [tokenState(TOKEN, 400n)]),
    transfers: [sent(ACCOUNT, BOB, 100n)],
  });
  assert.deepEqual(result.notices, ['balance_changes_unexplained', 'eth_change_unexplained']);
});

test('decodes real Transfer logs strictly and skips lookalikes', () => {
  const topic = keccak256(toHex('Transfer(address,address,uint256)'));
  const pad = (address: Address) => `0x${address.slice(2).padStart(64, '0')}` as Hex;
  const value = encodeAbiParameters([{ type: 'uint256' }], [42n]);

  const transfers = decodeTransferLogs([
    { address: TOKEN, topics: [topic, pad(ACCOUNT), pad(BOB)], data: value },
    { address: '0xfffffffffffffffffffffffffffffffffffffffe', topics: [topic, pad(ACCOUNT), pad(BOB)], data: value },
    // Lookalike: same signature but `to` is not indexed (wrong topic count) -> skipped.
    { address: TOKEN, topics: [topic, pad(ACCOUNT)], data: value },
    // Unrelated event -> skipped.
    { address: TOKEN, topics: [keccak256(toHex('Approval(address,address,uint256)')), pad(ACCOUNT), pad(BOB)], data: value },
  ]);

  assert.deepEqual(transfers, [
    { token: TOKEN, from: ACCOUNT, to: BOB, value: 42n },
    { kind: 'native', from: ACCOUNT, to: BOB, value: 42n },
  ]);
  assert.deepEqual(discoverUnnamedTokens(intentTo(), {
    steps: [{ ...execution([]).steps[0]!, transfers }],
  }), []);
});

test('finds tokens that moved the account but no step names', () => {
  const found = discoverUnnamedTokens(intentTo(), execution([
    sent(ACCOUNT, BOB, 100n),
    sent(TOKEN, ACCOUNT, 1n, GIFT),
    sent(TOKEN, BOB, 5n, DEAD), // does not involve the account
  ]));
  assert.deepEqual(found, [GIFT]);
});
