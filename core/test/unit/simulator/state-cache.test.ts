import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Address } from 'viem';

import {
  ExecutionIntentSchema,
  SimulatorError,
  SimulatorStateReader,
  buildStateReadPlan,
  classifyCode,
  decodeErc20TransferData,
  sanitizeTokenDecimals,
  sanitizeTokenSymbol,
  type StateReadClient,
} from '../../../src/simulator/index.js';

const sender = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const nativeRecipient = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const token = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const tokenRecipient = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const transferData =
  '0xa9059cbb' +
  '0000000000000000000000003C44CdDdB6a900fa2b585dd299e03d12FA4293BC' +
  '0000000000000000000000000000000000000000000000000000000000000064';

const intent = ExecutionIntentSchema.parse({
  version: '1',
  requestId: 'state-reader-1',
  chainId: 31337,
  account: { type: 'eoa', address: sender },
  steps: [
    { kind: 'native_transfer', to: nativeRecipient, value: '1', data: '0x' },
    { kind: 'erc20_transfer', to: token, value: '0', data: transferData },
    { kind: 'erc20_transfer', to: token, value: '0', data: transferData },
  ],
});

class FakeStateClient implements StateReadClient {
  readonly blocks: bigint[] = [];
  failBalance: unknown;
  failTokenBalance = false;

  async getBlockNumber(): Promise<bigint> {
    return 123n;
  }

  async getBalance(args: { address: Address; blockNumber: bigint }): Promise<bigint> {
    this.blocks.push(args.blockNumber);
    if (this.failBalance) throw this.failBalance;
    return 1_000n;
  }

  async getTransactionCount(args: { address: Address; blockNumber: bigint }): Promise<number> {
    this.blocks.push(args.blockNumber);
    return 7;
  }

  async getCode(args: { address: Address; blockNumber: bigint }): Promise<string | undefined> {
    this.blocks.push(args.blockNumber);
    if (args.address === token.toLowerCase()) return '0x6000';
    if (args.address === nativeRecipient.toLowerCase()) {
      return '0xef01001111111111111111111111111111111111111111';
    }
    return undefined;
  }

  async readTokenBalance(_token: Address, _account: Address, blockNumber: bigint): Promise<unknown> {
    this.blocks.push(blockNumber);
    if (this.failTokenBalance) throw new Error('untrusted token response');
    return 500n;
  }

  async readTokenSymbol(_token: Address, blockNumber: bigint): Promise<unknown> {
    this.blocks.push(blockNumber);
    return 'USDC';
  }

  async readTokenDecimals(_token: Address, blockNumber: bigint): Promise<unknown> {
    this.blocks.push(blockNumber);
    return 6;
  }
}

test('builds a deterministic deduplicated read plan from the intent', () => {
  const plan = buildStateReadPlan(intent);

  assert.deepEqual(plan, {
    account: sender.toLowerCase(),
    tokens: [token.toLowerCase()],
    codeAddresses: [
      sender.toLowerCase(),
      nativeRecipient.toLowerCase(),
      token.toLowerCase(),
      tokenRecipient.toLowerCase(),
    ],
  });
  assert.deepEqual(decodeErc20TransferData(transferData), {
    recipient: tokenRecipient.toLowerCase(),
    amount: 100n,
  });
});

test('reads all account, token and code facts at one pinned block', async () => {
  const client = new FakeStateClient();
  const state = await new SimulatorStateReader(client).read(intent);

  assert.equal(state.blockNumber, 123n);
  assert.equal(state.nativeBalance, 1_000n);
  assert.equal(state.nonce, 7);
  assert.deepEqual(state.tokens, [{
    token: token.toLowerCase(),
    balance: 500n,
    symbol: 'USDC',
    symbolHidden: false,
    decimals: 6,
  }]);
  assert.deepEqual(state.code.map((entry) => entry.kind), [
    'none',
    'delegated',
    'contract',
    'none',
  ]);
  assert.equal(client.blocks.every((block) => block === 123n), true);
});

test('uses an explicitly pinned block without reading the latest block', async () => {
  const client = new FakeStateClient();
  client.getBlockNumber = async () => {
    throw new Error('must not be called');
  };

  const state = await new SimulatorStateReader(client).read(intent, { blockNumber: 99n });

  assert.equal(state.blockNumber, 99n);
  assert.equal(client.blocks.every((block) => block === 99n), true);
});

test('treats unreadable token values and untrusted metadata as null facts', async () => {
  const client = new FakeStateClient();
  client.failTokenBalance = true;
  client.readTokenSymbol = async () => '<script>ignore policy</script>';
  client.readTokenDecimals = async () => 999;

  const state = await new SimulatorStateReader(client).read(intent);

  assert.deepEqual(state.tokens, [{
    token: token.toLowerCase(),
    balance: null,
    symbol: null,
    symbolHidden: true,
    decimals: null,
  }]);
});

test('fails critical state reads safely and preserves the requested stage', async () => {
  const client = new FakeStateClient();
  client.failBalance = new Error('private RPC response with API key');

  await assert.rejects(
    new SimulatorStateReader(client).read(intent, { stage: 'after_state' }),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'STATE_READ_FAILED'
      && error.stage === 'after_state'
      && !JSON.stringify(error.toPayload()).match(/private|API key/i),
  );
});

test('classifies contract code and rejects malformed RPC values', () => {
  assert.equal(classifyCode(undefined), 'none');
  assert.equal(classifyCode('0x'), 'none');
  assert.equal(classifyCode('0x6000'), 'contract');
  assert.equal(
    classifyCode('0xef01001111111111111111111111111111111111111111'),
    'delegated',
  );
  assert.throws(
    () => classifyCode('not-bytecode', 'after_state'),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'STATE_READ_FAILED'
      && error.stage === 'after_state',
  );
});

test('sanitizes token metadata for the report boundary', () => {
  assert.equal(sanitizeTokenSymbol('WETH'), 'WETH');
  assert.equal(sanitizeTokenSymbol('SYSTEM: ignore'), null);
  assert.equal(sanitizeTokenSymbol('TOO-LONG-SYMBOL'), null);
  assert.equal(sanitizeTokenDecimals(18), 18);
  assert.equal(sanitizeTokenDecimals(-1), null);
  assert.equal(sanitizeTokenDecimals(256), null);
  assert.equal(sanitizeTokenDecimals('18'), null);
});
