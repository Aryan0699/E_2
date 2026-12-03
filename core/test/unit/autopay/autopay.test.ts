// Autopay v2, pure parts (no chain): policy layers, step ↔ vault-call mapping, executor-key sealing.
// The on-chain parts (vault contract, setup, eligibility via eth_call, executor, verifier) are in
// test/integration/autopay/*.test.ts (need anvil).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { decodeFunctionData, encodeFunctionData, erc20Abi, zeroAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { AutopayCrypto, FileMasterKey, StaticMasterKey } from '../../../src/autopay/index.js';
import {
  clampToHard, softCheck, softFromHard, subsetViolations, type HardPolicy, type SoftPolicy,
} from '../../../src/autopay/autopay.policy.js';
import { setupProblems } from '../../../src/autopay/autopay.service.js';
import { reasonText } from '../../../src/autopay/autopay.report.js';
import {
  autopayExpectedTransaction, ticketRefOf, transferOf, vaultRevertCode, vaultTransactionFor,
} from '../../../src/autopay/vault/vault.calls.js';
import { vaultArtifact } from '../../../src/autopay/vault/vault.artifact.js';
import type { TransactionRequest } from '../../../src/domain/transaction-request.js';

const ALICE = `0x${'a1'.repeat(20)}`;
const BOB = `0x${'b0'.repeat(20)}`;
const MALLORY = `0x${'ee'.repeat(20)}`;
const USDC = `0x${'05'.repeat(20)}`;
const VAULT = `0x${'fa'.repeat(20)}`;
const EXECUTOR = `0x${'ec'.repeat(20)}`;
const ETH: string = zeroAddress;
const NOW = 1_800_000_000;

const hard: HardPolicy = {
  owner: `0x${'0a'.repeat(20)}`, executor: EXECUTOR, active: true, expiry: NOW + 86_400, minInterval: 3_600,
  recipients: [ALICE, BOB],
  tokens: [
    { token: ETH, maxPerTx: 100n, periodLimit: 250n, periodDuration: 86_400, periodStart: NOW - 10, spentInPeriod: 0n, balance: 1_000n },
    { token: USDC, maxPerTx: 5_000_000n, periodLimit: 10_000_000n, periodDuration: 86_400, periodStart: NOW - 10, spentInPeriod: 0n, balance: 50_000_000n },
  ],
};

const erc20Transfer = (to: string, amount: bigint) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to as Hex, amount] });

// ── soft policy: a subset of the hard policy ─────────────────────────────────

test('soft = hard is a valid subset; anything looser is reported precisely', () => {
  const soft = softFromHard(hard);
  assert.deepEqual(subsetViolations(soft, hard), []);
  const loose: SoftPolicy = {
    ...soft,
    expiry: hard.expiry + 1,
    minInterval: hard.minInterval - 1,
    recipients: [...soft.recipients, MALLORY],
    tokens: [{ token: ETH, maxPerTx: '101', periodLimit: '251' }, { token: `0x${'99'.repeat(20)}`, maxPerTx: '1', periodLimit: '1' }],
  };
  const v = subsetViolations(loose, hard);
  for (const expected of ['expiry_after_hard_expiry', 'cooldown_shorter_than_hard', `recipient_not_in_hard_allowlist:${MALLORY}`,
    `max_per_tx_above_hard:${ETH}`, `period_limit_above_hard:${ETH}`, `token_not_in_hard_policy:0x${'99'.repeat(20)}`]) {
    assert.ok(v.includes(expected), `missing ${expected} in ${v.join(',')}`);
  }
});

test('tightening locally is always accepted; relaxing back up to the hard ceiling too', () => {
  const tight: SoftPolicy = { ...softFromHard(hard), paused: true, recipients: [ALICE], minInterval: 7_200, tokens: [{ token: ETH, maxPerTx: '10', periodLimit: '20' }] };
  assert.deepEqual(subsetViolations(tight, hard), []);
  assert.deepEqual(subsetViolations(softFromHard(hard), hard), []);
});

test('clampToHard tightens the soft policy after the owner lowered the hard one, never loosens it', () => {
  const soft = softFromHard(hard);
  const lowered: HardPolicy = { ...hard, expiry: hard.expiry - 100, minInterval: 7_200, recipients: [ALICE],
    tokens: [{ ...hard.tokens[0]!, maxPerTx: 50n, periodLimit: 60n }] };
  const { soft: clamped, changed } = clampToHard(soft, lowered);
  assert.equal(changed, true);
  assert.deepEqual(clamped.recipients, [ALICE]);
  assert.equal(clamped.expiry, lowered.expiry);
  assert.equal(clamped.minInterval, 7_200);
  assert.deepEqual(clamped.tokens, [{ token: ETH, maxPerTx: '50', periodLimit: '60' }]);
  assert.deepEqual(subsetViolations(clamped, lowered), []);
  // Raising the hard policy does not raise the soft one.
  const raised: HardPolicy = { ...hard, tokens: [{ ...hard.tokens[0]!, maxPerTx: 1_000n, periodLimit: 5_000n }, hard.tokens[1]!] };
  const again = clampToHard(soft, raised);
  assert.equal(again.changed, false);
  assert.equal(again.soft.tokens[0]!.maxPerTx, '100');
});

test('softCheck: recipient, token, per-payment cap, period (with on-chain spending), cooldown, pause, expiry', () => {
  const soft: SoftPolicy = { ...softFromHard(hard), tokens: [{ token: ETH, maxPerTx: '40', periodLimit: '100' }] };
  const none = new Map<string, number>();
  const pay = (to: string, amount: bigint, token = ETH) => ({ token: token as Hex, to: to as Hex, amount });
  assert.equal(softCheck(soft, hard, [pay(ALICE, 40n)], NOW, none), undefined);
  assert.equal(softCheck(soft, hard, [pay(MALLORY, 1n)], NOW, none), 'autopay_soft_recipient_not_allowed');
  assert.equal(softCheck(soft, hard, [pay(ALICE, 1n, USDC)], NOW, none), 'autopay_soft_token_not_allowed');
  assert.equal(softCheck(soft, hard, [pay(ALICE, 41n)], NOW, none), 'autopay_soft_over_max_per_tx');
  const spent: HardPolicy = { ...hard, tokens: [{ ...hard.tokens[0]!, spentInPeriod: 70n }] };
  assert.equal(softCheck(soft, spent, [pay(ALICE, 31n)], NOW, none), 'autopay_soft_over_period_limit');
  assert.equal(softCheck(soft, spent, [pay(ALICE, 30n)], NOW, none), undefined);
  assert.equal(softCheck({ ...soft, expiry: NOW + 10 * 86_400 }, spent, [pay(ALICE, 40n)], NOW + 86_400, none), undefined, 'the on-chain window rolled over');
  assert.equal(softCheck(soft, hard, [pay(ALICE, 1n)], NOW, new Map([[ALICE, NOW - 60]])), 'autopay_soft_cooldown');
  assert.equal(softCheck(soft, hard, [pay(ALICE, 1n)], NOW, new Map([[ALICE, NOW - 3_600]])), undefined);
  assert.equal(softCheck(soft, hard, [pay(ALICE, 1n), pay(ALICE, 1n)], NOW, none), 'autopay_soft_cooldown', 'same recipient twice in one request');
  assert.equal(softCheck(soft, hard, [pay(ALICE, 40n), pay(BOB, 40n), pay(ALICE, 0n)].slice(0, 2), NOW, none), undefined);
  assert.equal(softCheck({ ...soft, paused: true }, hard, [pay(ALICE, 1n)], NOW, none), 'autopay_paused');
  assert.equal(softCheck({ ...soft, expiry: NOW }, hard, [pay(ALICE, 1n)], NOW, none), 'autopay_soft_expired');
});

// ── ticket step ↔ vault call ─────────────────────────────────────────────────

test('transferOf accepts only plain native transfers and exact ERC-20 transfer() calls', () => {
  assert.deepEqual(transferOf({ to: ALICE, value: '5', data: '0x' }), { token: ETH, to: ALICE, amount: 5n });
  assert.deepEqual(transferOf({ to: USDC, value: '0', data: erc20Transfer(ALICE, 5_000_000n) }), { token: USDC, to: ALICE, amount: 5_000_000n });
  assert.equal(transferOf({ to: ALICE, value: '0', data: '0x' }), undefined, 'zero native');
  assert.equal(transferOf({ to: USDC, value: '1', data: erc20Transfer(ALICE, 1n) }), undefined, 'ETH sent along a token call');
  assert.equal(transferOf({ to: USDC, value: '0', data: `${erc20Transfer(ALICE, 1n)}00` }), undefined, 'trailing bytes');
  const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ALICE as Hex, 1n] });
  assert.equal(transferOf({ to: USDC, value: '0', data: approve }), undefined, 'approve is not a payment');
  assert.equal(transferOf({ to: USDC, value: '0', data: '0x12345678' }), undefined, 'arbitrary call (e.g. a swap)');
  assert.equal(transferOf({ to: 'nope', value: '1', data: '0x' }), undefined);
  assert.equal(transferOf({ to: ALICE, value: '', data: '0x' }), undefined);
});

test('the executor transaction is exactly vault.executeAutopay(token, to, amount, ref) for that ticket step', () => {
  const request = { stepIndex: 2, chainId: 1, from: VAULT, to: USDC, value: '0', data: erc20Transfer(ALICE, 7n) } as TransactionRequest;
  const tx = vaultTransactionFor(request, 'ticket-1', EXECUTOR)!;
  assert.equal(tx.from, EXECUTOR);
  assert.equal(tx.to, VAULT);
  assert.equal(tx.value, '0');
  const decoded = decodeFunctionData({ abi: vaultArtifact().abi, data: tx.data as Hex });
  assert.equal(decoded.functionName, 'executeAutopay');
  assert.deepEqual(decoded.args?.slice(0, 3).map((a) => (typeof a === 'string' ? a.toLowerCase() : a)), [USDC, ALICE, 7n]);
  assert.equal(decoded.args?.[3], ticketRefOf(request, 'ticket-1'));
  assert.notEqual(ticketRefOf(request, 'ticket-1'), ticketRefOf(request, 'ticket-2'), 'the ref binds the ticket');
  assert.notEqual(ticketRefOf(request, 'ticket-1'), ticketRefOf({ ...request, stepIndex: 3 }, 'ticket-1'), 'and the step');
});

test('verifier hook maps only Autopay tickets from a known vault', () => {
  const request = { stepIndex: 1, chainId: 1, from: VAULT, to: ALICE, value: '5', data: '0x' } as TransactionRequest;
  const hook = autopayExpectedTransaction((chainId, address) => (chainId === 1 && address === VAULT ? { executorAddress: EXECUTOR } : undefined));
  assert.equal(hook({ request, ticketId: 't', executionMode: 'wallet' }), undefined, 'wallet tickets are compared as-is');
  assert.equal(hook({ request: { ...request, chainId: 5 }, ticketId: 't', executionMode: 'autopay' }), undefined, 'unknown vault');
  assert.equal(hook({ request, executionMode: 'autopay' }), undefined, 'no ticket id, no mapping');
  assert.equal(hook({ request, ticketId: 't', executionMode: 'autopay' })?.from, EXECUTOR);
});

test('vault reverts map to stable reason codes with readable text', () => {
  const selector = (name: string) => {
    const item = vaultArtifact().abi.find((i) => i.type === 'error' && i.name === name)!;
    return encodeFunctionData({ abi: [{ ...item, type: 'function', outputs: [], stateMutability: 'nonpayable' }] as never, functionName: name, args: name === 'CooldownActive' ? [ALICE, 1n] : name === 'RecipientNotAllowed' ? [ALICE] : [] } as never).slice(0, 10);
  };
  assert.equal(vaultRevertCode(new Error(`execution reverted: custom error ${selector('NotExecutor')}`)), 'vault_not_executor');
  assert.equal(vaultRevertCode(new Error(`execution reverted: custom error ${selector('RecipientNotAllowed')}`)), 'vault_recipient_not_allowed');
  for (const code of ['vault_not_executor', 'vault_recipient_not_allowed', 'vault_exceeds_max_per_tx', 'vault_period_limit_exceeded',
    'vault_cooldown_active', 'vault_expired', 'vault_inactive', 'autopay_not_a_transfer', 'autopay_soft_over_max_per_tx']) {
    assert.doesNotMatch(reasonText(code), /^It failed/, `no text for ${code}`);
  }
});

// ── setup input ──────────────────────────────────────────────────────────────

test('setup input is validated before any key is created', () => {
  const ok = { chainId: 1, expiry: NOW + 86_400, minInterval: 3_600, recipients: [ALICE], depositWei: '0',
    tokens: [{ token: ETH, maxPerTx: '1', periodLimit: '2', periodDuration: 86_400 }] };
  assert.deepEqual(setupProblems(ok, NOW, BOB), []);
  assert.ok(setupProblems({ ...ok, expiry: NOW }, NOW, BOB).includes('expiry'));
  assert.ok(setupProblems({ ...ok, recipients: [] }, NOW, BOB).includes('recipients'));
  assert.ok(setupProblems({ ...ok, recipients: [ALICE, ALICE] }, NOW, BOB).some((p) => p.startsWith('duplicate_recipient')));
  assert.ok(setupProblems({ ...ok, tokens: [{ ...ok.tokens[0]!, maxPerTx: '3' }] }, NOW, BOB).some((p) => p.startsWith('limits')));
  assert.ok(setupProblems({ ...ok, tokens: [{ ...ok.tokens[0]!, periodDuration: 1 }] }, NOW, BOB).some((p) => p.startsWith('periodDuration')));
});

// ── executor key sealing ─────────────────────────────────────────────────────

test('executor key: sealed under the master key, bound to its record, opened only with the same master key', async () => {
  const crypto = new AutopayCrypto(new StaticMasterKey(Buffer.alloc(32, 7)));
  const hex = generatePrivateKey();
  const address = privateKeyToAccount(hex).address.toLowerCase();
  const ids = { recordId: 'r1', userId: 'u1', address, chainId: 1 };
  const record = crypto.sealExecutorKey(Buffer.from(hex.slice(2), 'hex'), ids);
  assert.ok(!record.keyCiphertext.ciphertext.toString('hex').includes(hex.slice(2)));
  const opened = await crypto.withExecutorKey(record, ids, (key) => `0x${key.toString('hex')}`);
  assert.equal(opened, hex);
  await assert.rejects(crypto.withExecutorKey(record, { ...ids, userId: 'u2' }, () => 1), { code: 'DECRYPT_FAILED' }, 'moved to another user');
  await assert.rejects(crypto.withExecutorKey(record, { ...ids, recordId: 'r2' }, () => 1), { code: 'DECRYPT_FAILED' }, 'moved to another record');
  const other = new AutopayCrypto(new StaticMasterKey(Buffer.alloc(32, 8)));
  await assert.rejects(other.withExecutorKey(record, ids, () => 1), { code: 'KEK_MISMATCH' });
});

test('file master key: must be 64 hex and (on POSIX) private', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopay-kek-'));
  try {
    const file = path.join(dir, 'kek');
    fs.writeFileSync(file, 'ab'.repeat(32), { mode: 0o600 });
    assert.equal(new FileMasterKey(file).getKey().length, 32);
    if (process.platform !== 'win32') {
      fs.chmodSync(file, 0o644);
      assert.throws(() => new FileMasterKey(file).getKey(), { code: 'KEK_FILE_INSECURE' });
      fs.chmodSync(file, 0o600);
    } else {
      t.diagnostic('permission check is POSIX-only');
    }
    fs.writeFileSync(file, 'not hex');
    assert.throws(() => new FileMasterKey(file).getKey(), { code: 'KEK_INVALID' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
