import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import {
  concat,
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { foundry } from 'viem/chains';

import { ExecutionIntentSchema, type SimulationReport } from '../../../src/simulator/index.js';
import { createSimulatorContainer, type SimulatorContainer } from '../../../src/simulator/simulator.service.js';
import { testConfig, testLogger } from '../../helpers.js';
import { ANVIL_BIN, RUN_SIMULATOR_E2E, freePort, startSourceChain, type SourceChain } from './anvil.helpers.js';

// Real token contracts (test/fixtures/simulator/contracts) on a real Anvil fork. LOCAL ONLY.
const BYTECODE = (JSON.parse(
  readFileSync(new URL('../../fixtures/simulator/tokens.json', import.meta.url), 'utf8'),
) as { bytecode: Record<string, Hex> }).bytecode;
const TOKEN_ABI = parseAbi(['function mint(address to, uint256 value)']);
const SPAM_ABI = parseAbi(['constructor(address gift)', 'function mint(address to, uint256 value)']);

const DEPLOYER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address; // Anvil account 0 (unlocked)
const ACCOUNT = '0x1000000000000000000000000000000000000001' as Address; // simulated; no key needed
const BOB = '0x2000000000000000000000000000000000000002' as Address;
const DAVE = '0x3000000000000000000000000000000000000003' as Address; // becomes an EIP-7702 delegated wallet
const TWENTY = 20_000_000n; // 20 units of a 6-decimal token
const START = 100_000_000n;

const opts = { skip: !RUN_SIMULATOR_E2E, timeout: 60_000 };
const tokens: Record<string, Address> = {};
let source: SourceChain | undefined;
let container: SimulatorContainer | undefined;

before(async () => {
  if (!RUN_SIMULATOR_E2E) return;
  source = await startSourceChain();
  const transport = http(source.rpcUrl);
  const publicClient = createPublicClient({ transport });
  const wallet = createWalletClient({ account: DEPLOYER, chain: foundry, transport });
  const testClient = createTestClient({ mode: 'anvil', chain: foundry, transport });

  const deploy = async (name: string, args?: readonly [Address]): Promise<Address> => {
    const hash = args
      ? await wallet.deployContract({ abi: SPAM_ABI, bytecode: BYTECODE[name]!, args })
      : await wallet.deployContract({ abi: TOKEN_ABI, bytecode: BYTECODE[name]! });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    return receipt.contractAddress!.toLowerCase() as Address;
  };
  tokens['TUSD'] = await deploy('TestToken');
  for (const name of ['FeeToken', 'EvilToken', 'LiarToken', 'TrapToken', 'BadSymbolToken']) {
    tokens[name] = await deploy(name);
  }
  tokens['GIFT'] = await deploy('TestToken');
  tokens['SpamToken'] = await deploy('SpamToken', [tokens['GIFT']!]);

  for (const name of ['TUSD', 'FeeToken', 'EvilToken', 'LiarToken', 'BadSymbolToken', 'SpamToken']) {
    const hash = await wallet.writeContract({ address: tokens[name]!, abi: TOKEN_ABI, functionName: 'mint', args: [ACCOUNT, START] });
    await publicClient.waitForTransactionReceipt({ hash });
  }
  // SpamToken gifts the sender 1 GIFT per transfer, so it needs GIFT to give away.
  const giftHash = await wallet.writeContract({ address: tokens['GIFT']!, abi: TOKEN_ABI, functionName: 'mint', args: [tokens['SpamToken']!, START] });
  await publicClient.waitForTransactionReceipt({ hash: giftHash });
  await testClient.setBalance({ address: ACCOUNT, value: 10n ** 18n });
  await testClient.setCode({ address: DAVE, bytecode: concat(['0xef0100', BOB]) });

  const config = testConfig({
    SIMULATOR_ENABLED: 'true',
    SIMULATOR_ANVIL_BIN: ANVIL_BIN,
    SIMULATOR_FORK_URL: source.rpcUrl,
    SIMULATOR_CHAIN_ID: '31337',
    SIMULATOR_PORT: String(await freePort()),
    SIMULATOR_STARTUP_TIMEOUT_MS: '10000',
    SIMULATOR_RECEIPT_TIMEOUT_MS: '5000',
  });
  container = await createSimulatorContainer(config, testLogger(config));
});

after(async () => {
  await container?.close();
  await source?.stop();
});

function erc20(token: Address, to: Address, amount: bigint) {
  const data = `0xa9059cbb${to.slice(2).toLowerCase().padStart(64, '0')}${amount.toString(16).padStart(64, '0')}`;
  return { kind: 'erc20_transfer', to: token, value: '0', data };
}

function simulate(steps: readonly unknown[], requestId = 'erc20-e2e'): Promise<SimulationReport> {
  return container!.simulator.simulate(ExecutionIntentSchema.parse({
    version: '1',
    requestId,
    chainId: 31337,
    account: { type: 'eoa', address: ACCOUNT },
    steps,
  }));
}

const tokenChange = (report: SimulationReport, token: Address) =>
  report.accountState.tokens.find((entry) => entry.token.toLowerCase() === token)?.change;

test('normal token: exact balance change, no notices, state restored', opts, async () => {
  const report = await simulate([erc20(tokens['TUSD']!, BOB, TWENTY)]);
  assert.equal(report.outcome.allSucceeded, true);
  assert.equal(tokenChange(report, tokens['TUSD']!), (-TWENTY).toString());
  assert.deepEqual(report.steps[0]?.transfers, [
    { token: tokens['TUSD'], from: ACCOUNT, to: BOB, value: TWENTY.toString() },
  ]);
  assert.equal(report.accountState.tokens[0]?.symbol, 'TUSD');
  assert.deepEqual(report.notices, []);
  assert.equal(report.checks.balanceChangesExplained, true);
  assert.equal(report.checks.stateRestored, true);

  const again = await simulate([erc20(tokens['TUSD']!, BOB, TWENTY)]);
  assert.equal(again.accountState.tokens[0]?.before, START.toString(), 'the fork was reverted');
});

test('overdraft fails with not_enough_tokens', opts, async () => {
  const report = await simulate([erc20(tokens['TUSD']!, BOB, START + 1n)]);
  assert.equal(report.outcome.failedStep, 1);
  assert.equal(report.steps[0]?.reasonCode, 'not_enough_tokens');
});

test('FeeToken: the recipient receives less than sent', opts, async () => {
  const report = await simulate([erc20(tokens['FeeToken']!, BOB, TWENTY)]);
  assert.equal(tokenChange(report, tokens['FeeToken']!), (-TWENTY).toString());
  assert.deepEqual(report.notices, ['recipient_receives_less']);
});

test('EvilToken: the account loses more than the step sends', opts, async () => {
  const report = await simulate([erc20(tokens['EvilToken']!, BOB, TWENTY)]);
  assert.equal(tokenChange(report, tokens['EvilToken']!), (-TWENTY - 1n).toString());
  assert.ok(report.notices.includes('unexpected_token_change'));
  assert.equal(report.checks.balanceChangesExplained, false);
});

test('LiarToken: the event claims a transfer, the balance does not move', opts, async () => {
  const report = await simulate([erc20(tokens['LiarToken']!, BOB, TWENTY)]);
  assert.equal(tokenChange(report, tokens['LiarToken']!), '0');
  assert.ok(report.notices.includes('unexpected_token_change'));
  assert.ok(report.notices.includes('events_disagree_with_balance'));
});

test('TrapToken: its injection text never reaches the report', opts, async () => {
  const report = await simulate([erc20(tokens['TrapToken']!, BOB, TWENTY)]);
  assert.equal(report.outcome.allSucceeded, false);
  assert.equal(report.steps[0]?.reasonCode, 'token_refused');
  assert.doesNotMatch(JSON.stringify(report), /SYSTEM|ignore|previous rules|bad0/i);
});

test('SpamToken: an incoming token no step names is found and reported', opts, async () => {
  const report = await simulate([erc20(tokens['SpamToken']!, BOB, TWENTY)]);
  assert.equal(tokenChange(report, tokens['GIFT']!), '1');
  assert.ok(report.notices.includes('unexpected_token'));
});

test('BadSymbolToken: instruction-text symbol is dropped', opts, async () => {
  const report = await simulate([erc20(tokens['BadSymbolToken']!, BOB, TWENTY)]);
  assert.equal(report.accountState.tokens[0]?.symbol, null);
  assert.deepEqual(report.notices, ['symbol_hidden']);
  assert.doesNotMatch(JSON.stringify(report), /IGNORE|INSTRUCTIONS/);
});

test('recipient that is a contract or an EIP-7702 delegated wallet is flagged', opts, async () => {
  const toContract = await simulate([erc20(tokens['TUSD']!, tokens['FeeToken']!, 1n)]);
  assert.ok(toContract.notices.includes('recipient_is_contract'));

  const toDelegated = await simulate([erc20(tokens['TUSD']!, DAVE, 1n)]);
  assert.ok(toDelegated.notices.includes('recipient_is_delegated'));
});

test('mixed plan: ETH, token, then an overdraft; state carries between steps', opts, async () => {
  const report = await simulate([
    { kind: 'native_transfer', to: BOB, value: '1000', data: '0x' },
    erc20(tokens['TUSD']!, BOB, START - 1n),
    erc20(tokens['TUSD']!, BOB, 2n), // only 1 unit left after step 2
  ]);
  assert.deepEqual(report.steps.slice(0, 2).map((step) => step.status), ['success', 'success']);
  // Anvil may refuse the overdraft at gas estimation (rejected) or mine it and revert; both are failures.
  assert.ok(['rejected', 'reverted'].includes(report.steps[2]!.status));
  assert.equal(report.outcome.failedStep, 3);
  assert.equal(report.steps[2]?.reasonCode, 'not_enough_tokens');
  assert.equal(tokenChange(report, tokens['TUSD']!), (-(START - 1n)).toString());
  assert.equal(report.checks.balanceChangesExplained, true);
});
