// AutopayVault on a real local chain. Run:
//   RUN_SIMULATOR_E2E=1 SIMULATOR_ANVIL_BIN=<path to anvil> node --import tsx --test test/integration/autopay/*.test.ts
// (or `npm run test:autopay-vault`)

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,

  keccak256,
  toFunctionSelector,
  parseEther,
  publicActions,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { formatAbiItem } from 'viem/utils';
import { foundry } from 'viem/chains';
import { compile } from '../../../src/contracts/compile.js';
import { vaultArtifact } from '../../../src/autopay/vault/vault.artifact.js';
import { RUN_SIMULATOR_E2E, startSourceChain, type SourceChain } from '../simulator/anvil.helpers.js';

// Anvil's default dev keys (public, test-only).
const KEYS = {
  owner: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  executor: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  alice: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  bob: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  mallory: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
} as const satisfies Record<string, Hex>;

const MOCK_TOKEN = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
contract MockToken is ERC20 {
  constructor(address to) ERC20("Mock USD", "mUSD") { _mint(to, 1_000_000e6); }
  function decimals() public pure override returns (uint8) { return 6; }
}`;

const HOUR = 3600n;
const DAY = 86_400n;

describe('AutopayVault', { skip: !RUN_SIMULATOR_E2E && 'set RUN_SIMULATOR_E2E=1 (needs anvil)' }, () => {
  let chain: SourceChain;
  let pub: ReturnType<typeof createPublicClient>;
  let test: ReturnType<typeof createTestClient>;
  const acct = Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, privateKeyToAccount(v)])) as Record<keyof typeof KEYS, ReturnType<typeof privateKeyToAccount>>;
  const wallet = (who: keyof typeof KEYS) =>
    createWalletClient({ account: acct[who], chain: foundry, transport: http(chain.rpcUrl) }).extend(publicActions);
  const { abi, bytecode, runtimeCodeHash } = vaultArtifact();
  let tokenAbi: Abi;
  let tokenBytecode: Hex;
  let token: Address;

  before(async () => {
    chain = await startSourceChain();
    pub = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl) });
    test = createTestClient({ mode: 'anvil', chain: foundry, transport: http(chain.rpcUrl) });
    const t = compile({ 'MockToken.sol': MOCK_TOKEN }, 'cancun')['MockToken.sol:MockToken']!;
    tokenAbi = t.abi as unknown as Abi;
    tokenBytecode = t.bytecode;
    const hash = await wallet('owner').deployContract({ abi: tokenAbi, bytecode: tokenBytecode, args: [acct.owner.address] });
    token = (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
  });
  after(async () => { await chain?.stop(); });

  async function now(): Promise<bigint> {
    return (await pub.getBlock()).timestamp;
  }

  async function deployVault(opts: {
    executor?: Address;
    expiry?: bigint;
    minInterval?: bigint;
    recipients?: Address[];
    limits?: { token: Address; maxPerTx: bigint; periodLimit: bigint; periodDuration: bigint }[];
    value?: bigint;
  } = {}): Promise<Address> {
    const hash = await wallet('owner').deployContract({
      abi,
      bytecode,
      args: [
        opts.executor ?? acct.executor.address,
        opts.expiry ?? (await now()) + 7n * DAY,
        opts.minInterval ?? HOUR,
        opts.recipients ?? [acct.alice.address, acct.bob.address],
        opts.limits ?? [{ token: zeroAddress, maxPerTx: parseEther('0.1'), periodLimit: parseEther('0.25'), periodDuration: DAY }],
      ],
      value: opts.value ?? parseEther('1'),
    });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    return receipt.contractAddress!;
  }

  async function call(who: keyof typeof KEYS, vault: Address, functionName: string, args: unknown[] = [], value?: bigint): Promise<void> {
    const w = wallet(who);
    const { request } = await w.simulateContract({ address: vault, abi, functionName, args, account: acct[who], ...(value === undefined ? {} : { value }) });
    const hash = await w.writeContract(request);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success', `${functionName} mined but reverted`);
  }

  async function reverts(p: Promise<unknown>, errorName: string): Promise<void> {
    try {
      await p;
    } catch (error) {
      const revert = error instanceof BaseError ? error.walk((e) => e instanceof ContractFunctionRevertedError) : null;
      let name = revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
      // Deploy reverts are not decoded by viem: map the raw 4-byte selector through the vault ABI.
      const selector = /custom error (0x[0-9a-f]{8})/i.exec(String(error))?.[1]?.toLowerCase();
      if (!name && selector) {
        name = abi.filter((i) => i.type === 'error').find((i) => toFunctionSelector(formatAbiItem(i)) === selector)?.name;
      }
      assert.equal(name, errorName, `expected ${errorName}, got ${name ?? String(error)}`);
      return;
    }
    assert.fail(`expected revert ${errorName}`);
  }

  const pay = (who: keyof typeof KEYS, vault: Address, tok: Address, to: Address, amount: bigint, ref: Hex = keccak256('0x01')) =>
    call(who, vault, 'executeAutopay', [tok, to, amount, ref]);

  const advance = async (seconds: bigint) => {
    await test.increaseTime({ seconds: Number(seconds) });
    await test.mine({ blocks: 1 });
  };

  it('deploys with the owner = deployer, the configured policy, the ETH deposit and the canonical code hash', async () => {
    const vault = await deployVault();
    const p = (await pub.readContract({ address: vault, abi, functionName: 'policy' })) as {
      owner: Address; executor: Address; active: boolean; minInterval: bigint; recipients: readonly Address[];
      tokens: readonly { token: Address; maxPerTx: bigint; periodLimit: bigint; balance: bigint; remainingInPeriod: bigint }[];
    };
    assert.equal(p.owner, acct.owner.address);
    assert.equal(p.executor, acct.executor.address);
    assert.equal(p.active, true);
    assert.equal(p.minInterval, HOUR);
    assert.deepEqual([...p.recipients], [acct.alice.address, acct.bob.address]);
    assert.equal(p.tokens[0]!.balance, parseEther('1'));
    assert.equal(p.tokens[0]!.remainingInPeriod, parseEther('0.25'));
    const code = await pub.getCode({ address: vault });
    assert.equal(keccak256(code!), runtimeCodeHash, 'every vault must have the canonical runtime code');
  });

  it('rejects a bad setup: executor = owner, expiry in the past, maxPerTx > periodLimit', async () => {
    await reverts(deployVault({ executor: acct.owner.address }), 'InvalidAddress');
    await reverts(deployVault({ expiry: 1n }), 'InvalidExpiry');
    await reverts(deployVault({ limits: [{ token: zeroAddress, maxPerTx: 2n, periodLimit: 1n, periodDuration: DAY }] }), 'InvalidLimits');
  });

  it('executor pays an allowlisted recipient within the caps and emits Executed', async () => {
    const vault = await deployVault();
    const before = await pub.getBalance({ address: acct.alice.address });
    const ref = keccak256('0xabcd');
    await pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.1'), ref);
    assert.equal(await pub.getBalance({ address: acct.alice.address }) - before, parseEther('0.1'));
    const logs = await pub.getContractEvents({ address: vault, abi, eventName: 'Executed', fromBlock: 0n });
    assert.equal(logs.length, 1);
    assert.equal((logs[0]!.args as { ticketRef: Hex }).ticketRef, ref);
  });

  it('enforces maxPerTx, the period limit (across recipients) and rolls the period over', async () => {
    const vault = await deployVault({ minInterval: 0n });
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.11')), 'ExceedsMaxPerTx');
    await pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.1'));
    await pay('executor', vault, zeroAddress, acct.bob.address, parseEther('0.1'));
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.06')), 'PeriodLimitExceeded');
    await pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.05'));
    await advance(DAY);
    await pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.1'));
  });

  it('enforces the per-recipient cooldown, without blocking other recipients', async () => {
    const vault = await deployVault({ minInterval: HOUR });
    await pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.01'));
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.01')), 'CooldownActive');
    await pay('executor', vault, zeroAddress, acct.bob.address, parseEther('0.01'));
    await advance(HOUR);
    await pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.01'));
  });

  it('stops at expiry and when paused; resumes when the owner re-activates', async () => {
    const vault = await deployVault({ expiry: (await now()) + 2n * HOUR });
    await call('owner', vault, 'setActive', [false]);
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, 1n), 'Inactive');
    await call('owner', vault, 'setActive', [true]);
    await pay('executor', vault, zeroAddress, acct.alice.address, 1n);
    await advance(2n * HOUR);
    await reverts(pay('executor', vault, zeroAddress, acct.bob.address, 1n), 'Expired');
    await call('owner', vault, 'setExpiry', [(await now()) + DAY]);
    await pay('executor', vault, zeroAddress, acct.bob.address, 1n);
  });

  it('only the owner can change rules, add recipients, withdraw or revoke', async () => {
    const vault = await deployVault();
    for (const who of ['executor', 'mallory'] as const) {
      await reverts(call(who, vault, 'addRecipients', [[acct[who].address]]), 'NotOwner');
      await reverts(call(who, vault, 'setTokenLimits', [[{ token: zeroAddress, maxPerTx: parseEther('1'), periodLimit: parseEther('1'), periodDuration: DAY }]]), 'NotOwner');
      await reverts(call(who, vault, 'setExpiry', [(await now()) + 365n * DAY]), 'NotOwner');
      await reverts(call(who, vault, 'setMinInterval', [0n]), 'NotOwner');
      await reverts(call(who, vault, 'setExecutor', [acct.mallory.address]), 'NotOwner');
      await reverts(call(who, vault, 'setActive', [true]), 'NotOwner');
      await reverts(call(who, vault, 'withdraw', [zeroAddress, 1n]), 'NotOwner');
      await reverts(call(who, vault, 'revokeAndWithdraw', [[zeroAddress]]), 'NotOwner');
    }
    // Owner adds Mallory -> payable; owner removes -> not payable.
    await call('owner', vault, 'addRecipients', [[acct.mallory.address]]);
    await pay('executor', vault, zeroAddress, acct.mallory.address, 1n);
    await call('owner', vault, 'removeRecipients', [[acct.mallory.address]]);
    await advance(HOUR);
    await reverts(pay('executor', vault, zeroAddress, acct.mallory.address, 1n), 'RecipientNotAllowed');
  });

  it('revokeAndWithdraw kills the executor and returns all funds to the owner', async () => {
    const vault = await deployVault({ value: parseEther('0.5') });
    const before = await pub.getBalance({ address: acct.owner.address });
    await call('owner', vault, 'revokeAndWithdraw', [[zeroAddress]]);
    assert.equal(await pub.getBalance({ address: vault }), 0n);
    assert.ok((await pub.getBalance({ address: acct.owner.address })) > before + parseEther('0.49'));
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, 1n), 'NotExecutor');
  });

  it('ERC-20: approve + deposit, pay within the token caps, block un-enabled tokens and over-cap amounts', async () => {
    const vault = await deployVault({
      limits: [{ token, maxPerTx: 5_000_000n, periodLimit: 10_000_000n, periodDuration: DAY }],
      minInterval: 0n,
      value: 0n,
    });
    const owner = wallet('owner');
    const h = await owner.writeContract({ address: token, abi: tokenAbi, functionName: 'approve', args: [vault, 50_000_000n] });
    await pub.waitForTransactionReceipt({ hash: h });
    await call('owner', vault, 'deposit', [token, 50_000_000n]);
    await pay('executor', vault, token, acct.alice.address, 5_000_000n); // "send 5 USDC to Alice"
    assert.equal(await pub.readContract({ address: token, abi: tokenAbi, functionName: 'balanceOf', args: [acct.alice.address] }), 5_000_000n);
    await reverts(pay('executor', vault, token, acct.alice.address, 5_000_001n), 'ExceedsMaxPerTx');
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, 1n), 'TokenNotEnabled');
    await pay('executor', vault, token, acct.bob.address, 5_000_000n);
    await reverts(pay('executor', vault, token, acct.bob.address, 1n), 'PeriodLimitExceeded');
  });

  const update = (over: Partial<{
    setLimits: { token: Address; maxPerTx: bigint; periodLimit: bigint; periodDuration: bigint }[];
    disableTokens: Address[]; addRecipients: Address[]; removeRecipients: Address[];
    expiry: bigint; changeMinInterval: boolean; minInterval: bigint; executor: Address; active: number;
  }> = {}) => ({
    setLimits: [], disableTokens: [], addRecipients: [], removeRecipients: [], expiry: 0n,
    changeMinInterval: false, minInterval: 0n, executor: zeroAddress, active: 0, ...over,
  });

  it('updatePolicy: limits, recipients, expiry, cooldown and an ETH deposit change in ONE owner transaction', async () => {
    const vault = await deployVault({ value: parseEther('0.1') });
    await call('owner', vault, 'updatePolicy', [update({
      setLimits: [{ token: zeroAddress, maxPerTx: parseEther('0.5'), periodLimit: parseEther('1'), periodDuration: DAY }],
      addRecipients: [acct.mallory.address], removeRecipients: [acct.bob.address],
      expiry: (await now()) + 30n * DAY, changeMinInterval: true, minInterval: 0n,
    })], parseEther('0.4'));
    const p = (await pub.readContract({ address: vault, abi, functionName: 'policy' })) as {
      recipients: readonly Address[]; minInterval: bigint; tokens: readonly { maxPerTx: bigint; balance: bigint }[];
    };
    assert.deepEqual([...p.recipients].sort(), [acct.alice.address, acct.mallory.address].sort());
    assert.equal(p.minInterval, 0n);
    assert.equal(p.tokens[0]!.maxPerTx, parseEther('0.5'));
    assert.equal(p.tokens[0]!.balance, parseEther('0.5'), 'deposit in the same tx');
    await pay('executor', vault, zeroAddress, acct.mallory.address, parseEther('0.5'));
    await reverts(call('executor', vault, 'updatePolicy', [update({ active: 1 })]), 'NotOwner');
    await reverts(call('mallory', vault, 'updatePolicy', [update({ addRecipients: [acct.mallory.address] })]), 'NotOwner');
  });

  it('the executor can never be made a recipient (it would pay itself)', async () => {
    await reverts(deployVault({ recipients: [acct.executor.address] }), 'InvalidAddress');
    const vault = await deployVault();
    await reverts(call('owner', vault, 'addRecipients', [[acct.executor.address]]), 'InvalidAddress');
    await reverts(call('owner', vault, 'setExecutor', [acct.alice.address]), 'InvalidAddress');
  });

  it('a revoked vault can be restarted by its owner with a new executor in one transaction', async () => {
    const vault = await deployVault();
    await call('owner', vault, 'revoke');
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, 1n), 'NotExecutor');
    // New executor (here: bob is no longer a recipient so it can be one), activate, in one tx.
    await call('owner', vault, 'updatePolicy', [update({ removeRecipients: [acct.bob.address], executor: acct.bob.address, active: 1 })]);
    await pay('bob', vault, zeroAddress, acct.alice.address, 1n);
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, 1n), 'NotExecutor', );
  });

  it('ATTACK: a fully compromised executor key cannot move funds outside the hard policy', async () => {
    const vault = await deployVault({
      value: parseEther('1'),
      limits: [
        { token: zeroAddress, maxPerTx: parseEther('0.1'), periodLimit: parseEther('0.2'), periodDuration: DAY },
        { token, maxPerTx: 5_000_000n, periodLimit: 5_000_000n, periodDuration: DAY },
      ],
    });
    const owner = wallet('owner');
    await pub.waitForTransactionReceipt({ hash: await owner.writeContract({ address: token, abi: tokenAbi, functionName: 'approve', args: [vault, 100_000_000n] }) });
    await call('owner', vault, 'deposit', [token, 100_000_000n]);
    const ethBefore = await pub.getBalance({ address: vault });

    const farFuture = (await now()) + 3650n * DAY;
    const attempts: [string, () => Promise<void>, string][] = [
      ['pay attacker', () => pay('executor', vault, zeroAddress, acct.mallory.address, parseEther('0.1')), 'RecipientNotAllowed'],
      ['drain ETH in one tx', () => pay('executor', vault, zeroAddress, acct.alice.address, parseEther('1')), 'ExceedsMaxPerTx'],
      ['drain ERC-20 in one tx', () => pay('executor', vault, token, acct.alice.address, 100_000_000n), 'ExceedsMaxPerTx'],
      ['add itself as recipient', () => call('executor', vault, 'addRecipients', [[acct.mallory.address]]), 'NotOwner'],
      ['raise its own limits', () => call('executor', vault, 'setTokenLimits', [[{ token: zeroAddress, maxPerTx: parseEther('1'), periodLimit: parseEther('1'), periodDuration: 1n }]]), 'NotOwner'],
      ['withdraw', () => call('executor', vault, 'withdraw', [zeroAddress, parseEther('1')]), 'NotOwner'],
      ['swap executor', () => call('executor', vault, 'setExecutor', [acct.mallory.address]), 'NotOwner'],
      ['extend expiry', () => call('executor', vault, 'setExpiry', [farFuture]), 'NotOwner'],
    ];
    for (const [label, p, expected] of attempts) {
      await reverts(p(), expected).catch((e: unknown) => { throw new Error(`${label}: ${String(e)}`); });
    }
    // Spamming the same allowlisted recipient: one payment, then cooldown.
    await pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.1'));
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.1')), 'CooldownActive');
    // Rotating recipients: bounded by the period limit.
    await pay('executor', vault, zeroAddress, acct.bob.address, parseEther('0.1'));
    await advance(HOUR);
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, parseEther('0.1')), 'PeriodLimitExceeded');
    // Worst case in this period = periodLimit, not the balance.
    assert.equal(ethBefore - (await pub.getBalance({ address: vault })), parseEther('0.2'));
    // Owner revokes -> nothing more.
    await call('owner', vault, 'revoke');
    await advance(DAY);
    await reverts(pay('executor', vault, zeroAddress, acct.alice.address, 1n), 'NotExecutor');
  });
});
