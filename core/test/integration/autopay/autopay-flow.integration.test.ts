// Autopay v2 backend, end to end on a real local chain (anvil): setup through the service (the user's wallet deploys),
// vault recognition, hard/soft policy sync, routing (reference gate), and the executor sending a real
// executeAutopay transaction that the real verifier accepts. Run:
//   RUN_SIMULATOR_E2E=1 SIMULATOR_ANVIL_BIN=<path to anvil> node --import tsx --test test/integration/autopay/*.test.ts

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createPublicClient, createTestClient, createWalletClient, encodeFunctionData, erc20Abi, http, parseEther, publicActions,
  zeroAddress, type Abi, type Address, type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  AutopayCrypto, AutopayError, AutopayExecutor, AutopayKeystore, AutopayService, StaticMasterKey, VaultChain,
  autopayExpectedTransaction, autopayRepository, withAutopayAccount,
} from '../../../src/autopay/index.js';
import { compile } from '../../../src/contracts/compile.js';
import { vaultArtifact } from '../../../src/autopay/vault/vault.artifact.js';
import { closeDatabase, execute, initDatabase } from '../../../src/db/index.js';
import type { ChatScope, ReferenceGate } from '../../../src/chat/agent-runtime.js';
import type { ExecutionTicket } from '../../../src/domain/execution-ticket.js';
import { createViemExecutionVerifier } from '../../../src/execution/viem-verifier.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { RUN_SIMULATOR_E2E, startSourceChain, type SourceChain } from '../simulator/anvil.helpers.js';

const KEYS = {
  owner: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  stranger: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
} as const satisfies Record<string, Hex>;
const ALICE = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc' as Address;
const BOB = '0x90f79bf6eb2c4f870365e785982e1f101e93b906' as Address;
const MALLORY = '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65' as Address;
const CHAIN = 31337;
const DAY = 86_400;

const MOCK_TOKEN = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
contract MockToken is ERC20 {
  constructor(address to) ERC20("Mock USD", "mUSD") { _mint(to, 1_000_000e6); }
  function decimals() public pure override returns (uint8) { return 6; }
}`;

describe('Autopay v2 backend flow', { skip: !RUN_SIMULATOR_E2E && 'set RUN_SIMULATOR_E2E=1 (needs anvil)' }, () => {
  let chain: SourceChain;
  let dir: string;
  let pub: ReturnType<typeof createPublicClient>;
  let test: ReturnType<typeof createTestClient>;
  let service: AutopayService;
  let keystore: AutopayKeystore;
  let vaultChain: VaultChain;
  let token: Address;
  let tokenAbi: Abi;
  const owner = privateKeyToAccount(KEYS.owner);
  const stranger = privateKeyToAccount(KEYS.stranger);
  const actor = { userId: 'user-1', address: owner.address.toLowerCase() as Address };
  const wallet = (key: Hex) => createWalletClient({ account: privateKeyToAccount(key), chain: foundry, transport: http(chain.rpcUrl) }).extend(publicActions);
  const send = async (key: Hex, tx: { to?: Address; data?: Hex; value?: bigint }) => {
    const hash = await wallet(key).sendTransaction({ ...tx, chain: foundry } as never);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    return { hash, receipt };
  };
  const ownerCall = (functionName: string, args: unknown[], vault: Address) =>
    send(KEYS.owner, { to: vault, data: encodeFunctionData({ abi: vaultArtifact().abi, functionName, args } as never) });
  const nowSec = async () => Number((await pub.getBlock()).timestamp);

  before(async () => {
    chain = await startSourceChain();
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autopay-flow-')));
    const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
    initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
    pub = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl) });
    test = createTestClient({ mode: 'anvil', chain: foundry, transport: http(chain.rpcUrl) });
    vaultChain = new VaultChain({ rpcUrls: { [CHAIN]: chain.rpcUrl }, rpcTimeoutMs: 5_000 });
    keystore = new AutopayKeystore({ crypto: new AutopayCrypto(new StaticMasterKey(Buffer.alloc(32, 9))), rpcUrls: { [CHAIN]: chain.rpcUrl }, rpcTimeoutMs: 5_000 });
    service = new AutopayService({ keystore, repository: autopayRepository, chain: vaultChain, chainIds: [CHAIN] });
    const t = compile({ 'MockToken.sol': MOCK_TOKEN }, 'cancun')['MockToken.sol:MockToken']!;
    tokenAbi = t.abi as unknown as Abi;
    const deployed = await wallet(KEYS.owner).deployContract({ abi: tokenAbi, bytecode: t.bytecode, args: [owner.address] });
    token = (await pub.waitForTransactionReceipt({ hash: deployed })).contractAddress!.toLowerCase() as Address;
  });
  after(async () => {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
    await chain?.stop();
  });

  let vault: Address;

  it('setup: prepare → the user\'s wallet deploys (one tx, with the ETH deposit) → confirm verifies it on chain', async () => {
    assert.equal((await service.status(actor, CHAIN)).state, 'none');
    const prepared = service.prepare(actor, {
      chainId: CHAIN, expiry: (await nowSec()) + 7 * DAY, minInterval: 3_600, recipients: [ALICE, BOB], depositWei: parseEther('1').toString(),
      tokens: [
        { token: zeroAddress, maxPerTx: parseEther('0.1').toString(), periodLimit: parseEther('0.25').toString(), periodDuration: DAY },
        { token, maxPerTx: '5000000', periodLimit: '10000000', periodDuration: DAY },
      ],
    });
    assert.equal((await service.status(actor, CHAIN)).state, 'pending');
    const { hash, receipt } = await send(KEYS.owner, { data: prepared.deploy.data, value: BigInt(prepared.deploy.value) });
    vault = receipt.contractAddress!.toLowerCase() as Address;
    const status = await service.confirm(actor, { chainId: CHAIN, txHash: hash });
    assert.equal(status.state, 'active');
    assert.equal(status.vault?.vaultAddress, vault);
    assert.equal(status.hard?.owner, actor.address, 'owner = the user\'s wallet');
    assert.equal(status.hard?.executor, prepared.executorAddress);
    assert.deepEqual(status.soft?.recipients, [ALICE, BOB], 'soft policy starts equal to the hard policy');
    // Fund the executor with gas, and the vault with tokens (owner's approve + deposit).
    await send(KEYS.owner, { to: prepared.executorAddress as Address, value: parseEther('0.05') });
    await send(KEYS.owner, { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [vault, 50_000_000n] }) });
    await ownerCall('deposit', [token, 50_000_000n], vault);
  });

  it('refuses a vault the user does not own, or a look-alike contract', async () => {
    const recognizeStranger = await vaultChain.recognize(CHAIN, vault, stranger.address);
    assert.deepEqual(recognizeStranger, { ok: false, reason: 'owner_mismatch' });
    assert.deepEqual(await vaultChain.recognize(CHAIN, token, owner.address), { ok: false, reason: 'not_autopay_vault' });
    assert.deepEqual(await vaultChain.recognize(CHAIN, ALICE, owner.address), { ok: false, reason: 'no_code' });
  });

  it('local (0 gas) update: tightening is accepted, anything above the on-chain ceiling is refused', async () => {
    const status = await service.status(actor, CHAIN);
    const tighter = { ...status.soft!, tokens: status.soft!.tokens.map((t) => (t.token === zeroAddress ? { ...t, maxPerTx: parseEther('0.05').toString() } : t)) };
    assert.equal((await service.updateSoftPolicy(actor, CHAIN, tighter)).soft?.tokens.find((t) => t.token === zeroAddress)?.maxPerTx, parseEther('0.05').toString());
    await assert.rejects(service.updateSoftPolicy(actor, CHAIN, { ...tighter, recipients: [...tighter.recipients, MALLORY] }),
      (e: unknown) => e instanceof AutopayError && e.code === 'soft_policy_too_loose');
    await assert.rejects(service.updateSoftPolicy(actor, CHAIN, { ...tighter, tokens: tighter.tokens.map((t) => ({ ...t, maxPerTx: t.periodLimit, periodLimit: (BigInt(t.periodLimit) * 10n).toString() })) }),
      (e: unknown) => e instanceof AutopayError && e.code === 'soft_policy_too_loose');
    // Back to the ceiling is fine.
    await service.updateSoftPolicy(actor, CHAIN, { ...tighter, tokens: (await service.status(actor, CHAIN)).hard!.tokens.map((t) => ({ token: t.token, maxPerTx: t.maxPerTx, periodLimit: t.periodLimit })) });
  });

  const passthrough: ReferenceGate = { resolveArgs: async (args) => ({ ok: true, args }), maskOutput: async (t) => t };
  const scope = (): ChatScope => ({ userId: actor.userId, chatSessionId: 'chat', executionMode: 'autopay', autopaySessionRef: autopayRepository.liveVault(actor.userId, CHAIN)!.id });
  const gate = () => withAutopayAccount(passthrough, { repository: autopayRepository, enabled: true, eligibility: { chain: vaultChain, repository: autopayRepository } });
  const tokenTransfer = (to: Address, amount: bigint) => ({ kind: 'erc20_transfer', to: token, value: '0', data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }) });

  it('routing: an eligible transfer is moved to the vault account; everything else is refused with a reason, never built', async () => {
    const ok = await gate().resolveArgs({ chainId: CHAIN, steps: [tokenTransfer(ALICE, 5_000_000n)] }, scope());
    assert.equal(ok.ok, true);
    assert.deepEqual((ok as unknown as { args: { account: unknown } }).args.account, { type: 'eoa', address: vault });

    const cases: [string, unknown[], RegExp][] = [
      ['off-list recipient', [tokenTransfer(MALLORY, 1n)], /not enabled in your Autopay rules/],
      ['over the per-payment cap', [tokenTransfer(ALICE, 5_000_001n)], /per-payment limit/],
      ['a swap / contract call', [{ kind: 'contract_call', to: token, value: '0', data: '0x12345678' }], /swaps, approvals/],
      ['an approval', [{ kind: 'contract_call', to: token, value: '0', data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [MALLORY, 1n] }) }], /swaps, approvals/],
      ['same recipient twice', [tokenTransfer(ALICE, 1n), tokenTransfer(ALICE, 1n)], /paid too recently/],
    ];
    for (const [label, steps, message] of cases) {
      const r = await gate().resolveArgs({ chainId: CHAIN, steps }, scope());
      assert.equal(r.ok, false, label);
      assert.equal((r as { code: string }).code, 'AUTOPAY_NOT_ELIGIBLE', label);
      assert.match((r as { message: string }).message, message, label);
    }
    // Not opted in → untouched.
    const plain = await gate().resolveArgs({ chainId: CHAIN, steps: [tokenTransfer(MALLORY, 1n)] }, { ...scope(), executionMode: 'wallet' });
    assert.equal(plain.ok, true);
    assert.equal((plain as { args: { account?: unknown } }).args.account, undefined);
  });

  it('routing: the vault contract is the hard check (eth_call) — a cap the soft policy allows but the vault does not is refused', async () => {
    // The owner lowers the on-chain ETH cap; the stored soft policy still says 0.1 until the next sync.
    await ownerCall('setTokenLimits', [[{ token: zeroAddress, maxPerTx: parseEther('0.01'), periodLimit: parseEther('0.25'), periodDuration: BigInt(DAY) }]], vault);
    const r = await gate().resolveArgs({ chainId: CHAIN, steps: [{ kind: 'native_transfer', to: BOB, value: parseEther('0.05').toString(), data: '0x' }] }, scope());
    assert.equal(r.ok, false);
    // syncSoftPolicy clamped the soft policy into the lowered ceiling and recorded it.
    assert.equal(autopayRepository.getSoftPolicy(autopayRepository.liveVault(actor.userId, CHAIN)!.id)!.tokens.find((t) => t.token === zeroAddress)!.maxPerTx, parseEther('0.01').toString());
    assert.ok(service.audit(actor, CHAIN, 50).some((a) => a.action === 'soft_policy' && a.outcome === 'clamped_to_hard'));
  });

  it('executor: sends executor → vault.executeAutopay for the ticket, the real verifier confirms it, the recipient is paid, no wallet prompt', async () => {
    const record = autopayRepository.liveVault(actor.userId, CHAIN)!;
    const block = await pub.getBlockNumber();
    const request = { stepIndex: 1, chainId: CHAIN, from: vault, ...tokenTransfer(ALICE, 5_000_000n) };
    delete (request as { kind?: string }).kind;
    let current: ExecutionTicket = {
      executionMode: 'autopay', autopaySessionRef: record.id, id: 'ticket-1', userId: actor.userId, sessionId: 'chat', requestId: 'req-1',
      status: 'awaiting_approval', plan: null, intentHash: `0x${'11'.repeat(32)}` as never, chainId: CHAIN, account: { type: 'eoa', address: vault },
      simulatedBlock: block.toString(), simulation: null, transactionRequests: [request as never], stepCount: 1, executedSteps: 0,
      reasonCode: null, createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 600_000,
    } as unknown as ExecutionTicket;
    const verifier = createViemExecutionVerifier({
      clientFor: () => pub as never, confirmations: 1, receiptTimeoutMs: 5_000,
      expected: autopayExpectedTransaction((chainId, address) => autopayRepository.activeVaultByAddress(chainId, address)),
    });
    const calls: string[] = [];
    let txHash: Hex | undefined;
    let stepStatus: string | undefined;
    const ok = () => ({ ok: true as const, ticket: current, steps: [{ stepIndex: 1, attemptId: 'attempt-1' }] as never });
    const executor = new AutopayExecutor({
      service: {
        claimStep: () => { calls.push('claim'); return ok(); },
        authorizeWallet: () => { calls.push('authorize'); current = { ...current, status: 'executing' }; return ok(); },
        releaseClaim: () => { calls.push('release'); return ok(); },
        submitStep: (_id, input) => { calls.push('submit'); txHash = input.txHash as Hex; return ok(); },
        verifyStep: async () => {
          const v = await verifier.verify({ request: current.transactionRequests[0]!, txHash: txHash!, afterBlock: block, ticketId: current.id, executionMode: 'autopay' });
          calls.push(`verify:${v.kind}`);
          stepStatus = v.kind === 'confirmed' ? 'confirmed' : v.kind === 'pending' ? undefined : 'failed';
          if (v.kind === 'confirmed') current = { ...current, status: 'succeeded', executedSteps: 1 };
          return { outcome: 'settled' as const, ticket: current };
        },
        reject: (_id, input) => { calls.push(`reject:${input.reasonCode}`); current = { ...current, status: 'rejected' }; return ok(); },
        getTicket: () => ok(),
      },
      store: {
        get: () => current,
        listSteps: () => (stepStatus ? [{ ticketId: current.id, stepIndex: 1, status: stepStatus, txHash: txHash ?? null, blockNumber: null, nonce: null, reasonCode: null, createdAt: 0, updatedAt: 0 }] as never : []),
      },
      keystore,
      repository: autopayRepository,
      eligibility: { chain: vaultChain, repository: autopayRepository },
      pollIntervalMs: 1_000, stepTimeoutMs: 10_000, verifyIntervalMs: 50,
      candidates: () => (current.status === 'awaiting_approval' ? [current.id] : []),
    });
    const before = (await pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [ALICE] })) as bigint;
    await executor.tick();
    assert.deepEqual(calls, ['claim', 'authorize', 'submit', 'verify:confirmed']);
    const after = (await pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [ALICE] })) as bigint;
    assert.equal(after - before, 5_000_000n, 'Alice received 5 tokens from the vault');
    const mined = await pub.getTransaction({ hash: txHash! });
    assert.equal(mined.from.toLowerCase(), record.executorAddress, 'sent by the local executor key');
    assert.equal(mined.to?.toLowerCase(), vault, 'to the user\'s vault, nowhere else');
    const report = service.result(actor, 'ticket-1');
    assert.equal(report.status, 'succeeded');
    const events = await service.events(actor, CHAIN);
    assert.ok(events.some((e) => e.event === 'Executed'), 'the payment is on the vault\'s own on-chain trail');

    // The same ticket can never be executed twice.
    current = { ...current, status: 'awaiting_approval' };
    calls.length = 0;
    await executor.tick();
    assert.deepEqual(calls, [], 'already claimed');
  });

  it('a mined transaction that differs from the checked request is a mismatch, not a success', async () => {
    const record = autopayRepository.liveVault(actor.userId, CHAIN)!;
    const block = await pub.getBlockNumber();
    // A real vault payment to Bob…
    await test.increaseTime({ seconds: 3_601 });
    const execHash = await wallet(KEYS.owner).sendTransaction({ to: record.executorAddress, value: 1n, chain: foundry } as never);
    await pub.waitForTransactionReceipt({ hash: execHash });
    const verifier = createViemExecutionVerifier({
      clientFor: () => pub as never, confirmations: 1, receiptTimeoutMs: 5_000,
      expected: autopayExpectedTransaction((chainId, address) => autopayRepository.activeVaultByAddress(chainId, address)),
    });
    // …reported for a ticket that asked to pay Alice: from the owner, not the executor → not for this ticket.
    const v = await verifier.verify({
      request: { stepIndex: 1, chainId: CHAIN, from: vault, ...tokenTransfer(ALICE, 1n) } as never,
      txHash: execHash, afterBlock: block, ticketId: 'ticket-x', executionMode: 'autopay',
    });
    assert.equal(v.kind, 'not_for_ticket');
  });

  it('status says why it is not ready: an executor without gas is refused, never shown as ready', async () => {
    const record = autopayRepository.liveVault(actor.userId, CHAIN)!;
    assert.equal((await service.status(actor, CHAIN)).ready, true);
    const saved = await pub.getBalance({ address: record.executorAddress });
    await test.setBalance({ address: record.executorAddress, value: 0n });
    const status = await service.status(actor, CHAIN);
    assert.equal(status.ready, false);
    assert.equal(status.notReady, 'autopay_executor_no_gas');
    const r = await gate().resolveArgs({ chainId: CHAIN, steps: [tokenTransfer(BOB, 1n)] }, scope());
    assert.match((r as { message: string }).message, /no ETH left for network fees/);
    await test.setBalance({ address: record.executorAddress, value: saved });
  });

  it('pause (0 gas) stops routing at once; resume restores it; on-chain revoke stops it for good', async () => {
    await service.setPaused(actor, CHAIN, true);
    const paused = await gate().resolveArgs({ chainId: CHAIN, steps: [tokenTransfer(BOB, 1n)] }, scope());
    assert.equal((paused as { code: string }).code, 'AUTOPAY_NOT_SET_UP');
    await service.setPaused(actor, CHAIN, false);
    assert.equal((await gate().resolveArgs({ chainId: CHAIN, steps: [tokenTransfer(BOB, 1n)] }, scope())).ok, true);
    await ownerCall('revoke', [], vault);
    const revoked = await gate().resolveArgs({ chainId: CHAIN, steps: [tokenTransfer(BOB, 1n)] }, scope());
    assert.equal((revoked as { code: string }).code, 'AUTOPAY_NOT_ELIGIBLE');
    assert.ok(service.audit(actor, CHAIN, 100).some((a) => a.action === 'toggle' && a.outcome === 'paused'));
  });

  it('a revoked vault is reported as revoked, and can be restarted with a new executor instead of redeploying', async () => {
    assert.equal((await service.status(actor, CHAIN)).notReady, 'vault_revoked');
    await service.forget(actor, CHAIN);
    const none = await service.status(actor, CHAIN);
    assert.equal(none.state, 'none');
    assert.deepEqual(none.previousVaults, [vault], 'the old vault is offered for restart');
    await assert.rejects(service.prepareReuse({ ...actor, address: stranger.address.toLowerCase() as Address }, CHAIN, vault),
      (e: unknown) => e instanceof AutopayError && e.code === 'vault_not_recognized', 'only its owner can restart it');
    const reuse = await service.prepareReuse(actor, CHAIN, vault);
    await ownerCall('updatePolicy', [{ setLimits: [], disableTokens: [], addRecipients: [], removeRecipients: [], expiry: 0n,
      changeMinInterval: false, minInterval: 0n, executor: reuse.executorAddress, active: 1 }], vault);
    await send(KEYS.owner, { to: reuse.executorAddress as Address, value: parseEther('0.01') });
    const status = await service.confirm(actor, { chainId: CHAIN, vaultAddress: vault });
    assert.equal(status.state, 'active');
    assert.equal(status.ready, true, JSON.stringify(status.notReady));
    assert.equal((await gate().resolveArgs({ chainId: CHAIN, steps: [tokenTransfer(BOB, 1n)] }, scope())).ok, true);
  });

  it('only vaults running the current contract code are offered for restart; an outdated one gets a clear error', async () => {
    // The active vault is never offered; a look-alike (here: the token contract) is filtered out and refused clearly.
    const record = autopayRepository.liveVault(actor.userId, CHAIN)!;
    execute(`INSERT INTO autopay_vaults (id, user_id, chain_id, owner_address, vault_address, executor_address, enc_version, kek_id,
        wrap_salt, wrapped_dek, key_ciphertext, status, paused, created_at, updated_at)
      SELECT ?, user_id, chain_id, owner_address, ?, ?, enc_version, kek_id, wrap_salt, wrapped_dek, key_ciphertext, 'archived', 0, 1, 1
      FROM autopay_vaults WHERE id = ?`, ['ee'.repeat(32), token, '0x000000000000000000000000000000000000beef', record.id]);
    const status = await service.status(actor, CHAIN);
    assert.deepEqual(status.previousVaults, [], 'neither the active vault nor a non-vault address is offered');
    await assert.rejects(service.prepareReuse(actor, CHAIN, token),
      (e: unknown) => e instanceof AutopayError && e.code === 'vault_outdated');
  });
});
