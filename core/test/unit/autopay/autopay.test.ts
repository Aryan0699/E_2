import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeAbiParameters, parseTransaction, type Hex } from 'viem';

import {
  AutopayArming,
  AutopayCrypto,
  AutopayError,
  AutopayExecutor,
  AutopayKeystore,
  AutopayService,
  FileMasterKey,
  StaticMasterKey,
  autopayRepository,
  withAutopayAccount,
  type AutopayReport,
} from '../../../src/autopay/index.js';
import { newSessionToken, parseSessionToken, sessionIdOf } from '../../../src/autopay/autopay.crypto.js';
import { closeDatabase, execute, initDatabase, query, queryOne } from '../../../src/db/index.js';
import type { ReferenceGate } from '../../../src/chat/agent-runtime.js';
import type { ExecutionTicket } from '../../../src/domain/execution-ticket.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { configureHostRuntimes } from '../../../src/mcp/host_runtime.js';
import { HOST_META_KEY } from '../../../src/mcp/host_context.js';
import { tools } from '../../../src/mcp/registry.js';
import { resetProposeTransactionRuntimeForTests } from '../../../src/mcp/mcp_tools/propose_transaction.js';

const CHAIN = 11155111;
const PASS = 'correct horse battery staple';
const LIMITS = {
  chainIds: [CHAIN], maxSessionMs: 86_400_000, maxBudgetWei: 10n ** 18n, maxTxWei: 10n ** 17n, revealsPerHour: 5,
  maxPassphraseFailures: 3, passphraseLockMs: 60_000,
};
const KDF = { N: 2 ** 15, r: 8, p: 1 }; // the minimum allowed, to keep tests fast

let dir: string;
let now = 1_700_000_000_000;
const sent: Hex[] = [];
const receipts = new Map<string, { status: 'success' | 'reverted'; gasUsed: bigint }>();
let nextHash = 1;
const fakeClient = {
  getTransactionCount: async () => 7,
  estimateGas: async () => 21_000n,
  estimateFeesPerGas: async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }),
  getBalance: async () => 10n ** 16n,
  sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
    sent.push(serializedTransaction);
    return `0x${(nextHash++).toString(16).padStart(64, '0')}` as Hex;
  },
  getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
    const r = receipts.get(hash) ?? { status: 'success' as const, gasUsed: 21_000n };
    return { transactionHash: hash, status: r.status, gasUsed: r.gasUsed, effectiveGasPrice: 3n, blockNumber: 100n };
  },
};

const crypto = new AutopayCrypto(new StaticMasterKey(Buffer.alloc(32, 7)), { kdf: KDF });
const keystore = new AutopayKeystore({
  crypto, repository: autopayRepository, rpcUrls: {}, rpcTimeoutMs: 1_000, now: () => now, clientFor: () => fakeClient as never,
});
const arming = new AutopayArming({ repository: autopayRepository, ttlMs: 10 * 60_000, now: () => now });

function makeUser(name: string) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const actor = { userId: name, authSessionId: `auth-${name}`, address: wallet.address.toLowerCase() as `0x${string}` };
  const service = new AutopayService({
    keystore, arming, repository: autopayRepository, limits: LIMITS, listWallets: () => [actor.address], now: () => now,
  });
  return { wallet, actor, service };
}

const enableInput = (over: Partial<{ budgetWei: string; maxTxWei: string; passphrase: string }> = {}) => ({
  chainId: CHAIN, passphrase: PASS, budgetWei: '1000000', maxTxWei: '1000', durationMs: 3_600_000, ...over,
});

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autopay-db-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});

after(() => {
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('session tokens: only the hash is an id, and parsing is strict', () => {
  const fresh = newSessionToken();
  assert.match(fresh.token, /^aps_[A-Za-z0-9_-]{43}$/);
  assert.ok(parseSessionToken(fresh.token).equals(fresh.raw));
  assert.equal(sessionIdOf(fresh.raw), fresh.sessionId);
  assert.ok(!fresh.sessionId.includes(fresh.raw.toString('hex')));
  assert.throws(() => parseSessionToken('aps_short'));
  assert.throws(() => parseSessionToken(`xps_${fresh.raw.toString('base64url')}`));
});

test('file master key: must be 64 hex and (on POSIX) private', (t) => {
  const file = path.join(dir, 'kek');
  fs.writeFileSync(file, 'ab'.repeat(32), { mode: 0o600 });
  assert.equal(new FileMasterKey(file).getKey().length, 32);
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o644);
    assert.throws(() => new FileMasterKey(file).getKey(), { code: 'KEK_FILE_INSECURE' });
    // Restore private permissions so the next assertion reaches key parsing.
    fs.chmodSync(file, 0o600);
  } else {
    t.diagnostic('permission check is POSIX-only');
  }
  fs.writeFileSync(file, 'not hex');
  assert.throws(() => new FileMasterKey(file).getKey(), { code: 'KEK_INVALID' });
});

test('enable needs a strong passphrase the first time and the same one after; returns the session id once', async () => {
  const { actor, service } = makeUser('alice');
  await assert.rejects(service.enable(actor, enableInput({ passphrase: 'short' })), { code: 'weak_passphrase' });

  const first = await service.enable(actor, enableInput());
  assert.match(first.sessionId, /^aps_/);
  assert.equal(first.status.enabled, true);
  assert.equal(first.status.hasPassphrase, true);

  // Nothing stored is the token, the passphrase or the key.
  const rows = JSON.stringify(query(`SELECT * FROM autopay_sessions`)) + JSON.stringify(query(`SELECT * FROM autopay_wallets`));
  assert.ok(!rows.includes(first.sessionId.slice(4)));
  assert.ok(!rows.includes(PASS));

  await assert.rejects(service.enable(actor, enableInput({ passphrase: 'a wrong passphrase!!' })), { code: 'passphrase_invalid' });
  const second = await service.enable(actor, enableInput());
  assert.notEqual(second.sessionId, first.sessionId, 'every enable gives a new session id');
  // The old one is dead.
  assert.throws(() => arming.arm(actor.userId, first.sessionId));
});

test('wrong passphrases lock passphrase actions', async () => {
  const { actor, service } = makeUser('mallory');
  await service.enable(actor, enableInput());
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(service.enable(actor, enableInput({ passphrase: `nope nope nope ${i}` })), { code: 'passphrase_invalid' });
  }
  await assert.rejects(service.enable(actor, enableInput()), { code: 'passphrase_locked' });
  now += LIMITS.passphraseLockMs + 1;
  await service.enable(actor, enableInput());
});

test('reveal needs the wallet signature AND the passphrase', async () => {
  const { wallet, actor, service } = makeUser('bob');
  const { status } = await service.enable(actor, enableInput());
  const challenge = service.revealChallenge(actor, CHAIN);
  const signature = await wallet.signMessage({ message: challenge.message });
  await assert.rejects(service.reveal(actor, { challengeId: challenge.challengeId, signature, passphrase: 'wrong wrong wrong' }), { code: 'passphrase_invalid' });
  const again = service.revealChallenge(actor, CHAIN);
  const { privateKey } = await service.reveal(actor, {
    challengeId: again.challengeId, signature: await wallet.signMessage({ message: again.message }), passphrase: PASS,
  });
  assert.equal(privateKeyToAccount(privateKey).address.toLowerCase(), status.address);
  const rows = JSON.stringify(query(`SELECT * FROM autopay_wallets`));
  assert.ok(!rows.includes(privateKey.slice(2)), 'key stored in the clear');
});

test('the key cannot sign without the session token, even with the master key and the database', async () => {
  const { actor, service } = makeUser('carol');
  const { sessionId: token } = await service.enable(actor, enableInput());
  const wallet = autopayRepository.liveWallet(actor.userId, CHAIN)!;
  const session = autopayRepository.liveSession(wallet.id, now)!;
  const ids = { walletId: wallet.id, userId: wallet.userId, address: wallet.address, chainId: CHAIN, sessionId: session.id };

  await assert.rejects(crypto.withKeyByToken(wallet.key, session.key, randomBytes(32), ids, () => 0), { code: 'TOKEN_INVALID' });
  const raw = parseSessionToken(token);
  const address = await crypto.withKeyByToken(wallet.key, session.key, raw, ids, (key) => privateKeyToAccount(`0x${key.toString('hex')}`).address);
  assert.equal(address.toLowerCase(), wallet.address);
  // Another master key: nothing opens.
  const other = new AutopayCrypto(new StaticMasterKey(Buffer.alloc(32, 9)), { kdf: KDF });
  await assert.rejects(other.withKeyByToken(wallet.key, session.key, raw, ids, () => 0), { code: 'KEK_MISMATCH' });
  // The session's wrapped key moved to another user's ids: does not open.
  await assert.rejects(crypto.withKeyByToken(wallet.key, session.key, raw, { ...ids, userId: 'eve' }, () => 0));
});

test('arming: only a live session of the same user, only for tickets proposed after it, wiped on disable', async () => {
  const { actor, service } = makeUser('dave');
  const { sessionId: token } = await service.enable(actor, enableInput());
  const session = autopayRepository.liveSession(autopayRepository.liveWallet(actor.userId, CHAIN)!.id, now)!;
  assert.throws(() => arming.arm('someone-else', token));
  arming.arm(actor.userId, token);
  assert.equal(arming.tokenFor(actor.userId, session.id, now - 1), undefined, 'older ticket');
  const held = arming.tokenFor(actor.userId, session.id, now)!;
  assert.equal(sessionIdOf(held), session.id);
  service.disable(actor, CHAIN);
  assert.equal(arming.tokenFor(actor.userId, session.id, now), undefined);
});

// ── executor, end to end with a fake chain ──────────────────────────────────

function ticketFor(id: string, from: string, userId: string, values: string[], createdAt: number): ExecutionTicket {
  return {
    executionMode: 'autopay', autopaySessionRef: autopayRepository.liveSession(autopayRepository.walletByAddress(from)?.id ?? '', now)?.id ?? null,
    id, userId, sessionId: 'chat', requestId: `req-${id}`, status: 'awaiting_approval', plan: null, intentHash: `0x${'11'.repeat(32)}` as never,
    chainId: CHAIN, account: { type: 'eoa', address: from }, simulatedBlock: '99',
    simulation: {
      simulation: { chainId: CHAIN, blockNumber: '99', forkPid: null, steps: values.length, allSucceeded: true, failedStep: null, balanceChangesExplained: true, notices: [] },
      steps: values.map((v, i) => ({ step: i + 1, kind: 'native_transfer', status: 'success', reasonCode: null, gasUsed: '21000', gasCost: '63000', maxGasCost: '210000', nativeChange: `-${BigInt(v) + 63000n}`, tokenChanges: [] })),
      total: { nativeChange: '0', gasCost: '0', maxGasCost: '0', tokenChanges: [] },
    },
    transactionRequests: values.map((value, i) => ({ stepIndex: i + 1, chainId: CHAIN, from, to: `0x${'77'.repeat(20)}`, value, data: '0x' })),
    stepCount: values.length, executedSteps: 0, reasonCode: null, createdAt, updatedAt: createdAt, expiresAt: createdAt + 600_000,
  };
}

function harness(ticket: ExecutionTicket, revertStep?: number) {
  let current = ticket;
  const calls: string[] = [];
  const pending = new Map<number, string>();
  const settled = new Map<number, 'confirmed' | 'reverted'>();
  const ok = () => ({ ok: true as const, ticket: current, steps: [...pending].map(([stepIndex, attemptId]) => ({ stepIndex, attemptId }) as never) });
  const executor = new AutopayExecutor({
    service: {
      claimStep: (_id, { stepIndex }) => { calls.push(`claim:${stepIndex}`); pending.set(stepIndex, `attempt-${stepIndex}`); return ok(); },
      authorizeWallet: (_id, { stepIndex }) => { calls.push(`authorize:${stepIndex}`); current = { ...current, status: 'executing' }; return ok(); },
      releaseClaim: (_id, input) => { calls.push(`release:${input.stepIndex}${input.walletRejected ? ':rejected' : ''}`); if (input.walletRejected) current = { ...current, status: 'rejected' }; return ok(); },
      submitStep: (_id, { stepIndex, txHash, attemptId }) => {
        calls.push(`submit:${stepIndex}`);
        assert.equal(attemptId, `attempt-${stepIndex}`);
        if (stepIndex === revertStep) receipts.set(txHash, { status: 'reverted', gasUsed: 30_000n });
        return ok();
      },
      verifyStep: async ({ stepIndex }) => {
        settled.set(stepIndex, stepIndex === revertStep ? 'reverted' : 'confirmed');
        current = stepIndex === revertStep
          ? { ...current, status: 'failed', reasonCode: 'tx_reverted' }
          : { ...current, executedSteps: stepIndex, status: stepIndex === current.stepCount ? 'succeeded' : 'executing' };
        return { outcome: 'settled' as const, ticket: current };
      },
      reject: (_id, input) => { calls.push(`reject:${input.reasonCode}`); current = { ...current, status: 'rejected' }; return ok(); },
      getTicket: () => ok(),
    },
    store: { get: () => current, listSteps: () => [...settled].map(([stepIndex,status]) => ({ ticketId:ticket.id,stepIndex,status,txHash:null,blockNumber:null,nonce:null,reasonCode:null,createdAt:now,updatedAt:now })) },
    keystore,
    arming,
    repository: autopayRepository,
    gasReserveWei: 100_000n,
    pollIntervalMs: 1_000,
    stepTimeoutMs: 2_000,
    verifyIntervalMs: 1,
    now: () => now,
    candidates: () => (current.status === 'awaiting_approval' ? [ticket.id] : []),
  });
  return { executor, calls, current: () => current };
}

async function armedUser(name: string, over: Partial<{ budgetWei: string; maxTxWei: string }> = {}) {
  const user = makeUser(name);
  const { sessionId } = await user.service.enable(user.actor, enableInput(over));
  arming.arm(user.actor.userId, sessionId);
  const wallet = autopayRepository.liveWallet(user.actor.userId, CHAIN)!;
  return { ...user, wallet, session: () => autopayRepository.liveSession(wallet.id, now)! };
}

test('executor: no armed session id → nothing is signed', async () => {
  const { actor, service } = makeUser('erin');
  await service.enable(actor, enableInput());
  const wallet = autopayRepository.liveWallet(actor.userId, CHAIN)!;
  const h = harness(ticketFor('t-unarmed', wallet.address, actor.userId, ['100'], now));
  const before = sent.length;
  await h.executor.tick();
  assert.equal(sent.length, before);
  assert.deepEqual(h.calls, []);
});

test('executor: a normal wallet ticket never auto-signs, even with the same account and an armed session', async () => {
  const u = await armedUser('manual-ticket');
  const before = sent.length;
  const manual = harness({ ...ticketFor('manual', u.wallet.address, u.actor.userId, ['1'], now), executionMode: 'wallet', autopaySessionRef: null });
  await manual.executor.tick();
  assert.deepEqual(manual.calls, []);
  assert.equal(sent.length, before);
  const stale = harness({ ...ticketFor('stale', u.wallet.address, u.actor.userId, ['1'], now), autopaySessionRef: 'ff'.repeat(32) });
  await stale.executor.tick();
  assert.deepEqual(stale.calls, []);
  assert.equal(sent.length, before, 'a different session cannot authorize this ticket');
});

test('real MCP validation selects the authorized prompt wallet while preserving the signed-in identity', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const u = await armedUser('mcp-account');
  const sessionRef = u.session().id;
  const seen: Array<{ account: unknown; context: unknown }> = [];
  configureHostRuntimes({
    env: { APP_DB_PATH: path.join(dir, 'app.db'), AUTOPAY_ENABLED: 'true', LOG_LEVEL: 'fatal', RPC_URL_11155111: 'http://synthetic.invalid' },
    prepare: async (intent, context) => {
      seen.push({ account: intent.account, context });
      throw new Error('stop after validation');
    },
  });
  t.after(() => resetProposeTransactionRuntimeForTests());
  const simulate = tools.find((tool) => tool.name === 'simulate_transaction')!;
  const run = async (executionMode: 'wallet' | 'autopay', account?: string, ref = sessionRef, chainId = CHAIN) => {
    const result = await simulate.run({ chainId, steps: [{ kind: 'native_transfer', to: u.actor.address, value: '1' }],
      ...(account ? { account: { type: 'eoa', address: account } } : {}),
    }, { _meta: { [HOST_META_KEY]: {
      userId: u.actor.userId, chatSessionId: 'mcp-chat', walletAddress: u.actor.address, walletChainId: CHAIN,
      executionMode, autopaySessionRef: ref,
    } } } as never);
    const first = result.content[0];
    assert.ok(first?.type === 'text');
    return JSON.parse(first.text) as { error?: { code: string } };
  };

  await run('wallet', u.actor.address);
  await run('autopay', u.wallet.address);
  await run('autopay');
  assert.equal(seen.length, 3, 'all three requests reach preparation without an account mismatch');
  assert.deepEqual(seen.map((entry) => entry.account), [
    { type: 'eoa', address: u.actor.address }, { type: 'eoa', address: u.wallet.address }, { type: 'eoa', address: u.wallet.address },
  ]);
  assert.deepEqual(seen[1]?.context, { userId: u.actor.userId, sessionId: 'mcp-chat', walletId: u.actor.address,
    source: 'USER', executionMode: 'autopay', autopaySessionRef: u.session().id });

  const balanceOwners: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { id: number; method: string; params: any[] };
    let result: string;
    if (request.method === 'eth_chainId') result = '0xaa36a7';
    else if (request.method === 'eth_blockNumber') result = '0x12345';
    else if (request.method === 'eth_getBalance') { balanceOwners.push(String(request.params[0]).toLowerCase()); result = '0xde0b6b3a7640000'; }
    else if (request.params[0]?.data?.startsWith('0x1698ee82')) result = encodeAbiParameters([{ type: 'address' }], [u.actor.address]);
    else result = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint160' }, { type: 'uint32' }, { type: 'uint256' }], [10000n, 0n, 0, 50000n]);
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  });
  for (const executionMode of ['wallet', 'autopay'] as const) {
    const result = await tools.find((tool) => tool.name === 'swap_tokens')!.run({ tokenIn: 'ETH', tokenOut: 'LINK', amountIn: '0.0001', slippageBps: 50 },
      { _meta: { [HOST_META_KEY]: { userId: u.actor.userId, chatSessionId: 'mcp-chat', walletAddress: u.actor.address,
        walletChainId: CHAIN, executionMode, autopaySessionRef: sessionRef } } });
    assert.ok(!result.isError, JSON.stringify(result));
  }
  assert.deepEqual(balanceOwners, [u.actor.address, u.wallet.address], 'swap reads use the selected execution wallet, independently of login identity');

  assert.equal((await run('wallet', u.wallet.address)).error?.code, 'INVALID_INPUT');
  assert.equal((await run('autopay', u.actor.address)).error?.code, 'INVALID_INPUT');
  assert.equal((await run('autopay', undefined, 'ff'.repeat(32))).error?.code, 'AUTOPAY_SESSION_INVALID');
  assert.equal((await run('autopay', undefined, u.session().id, 1)).error?.code, 'AUTOPAY_SESSION_INVALID');
  u.service.disable(u.actor, CHAIN);
  assert.equal((await run('autopay', undefined)).error?.code, 'AUTOPAY_SESSION_INVALID');
  assert.equal(seen.length, 3, 'invalid contexts never reach preparation or fall back to the UI wallet');
});

test('executor: success — signs without a prompt, charges actual gas, ledger matches, report says what happened', async () => {
  const u = await armedUser('frank');
  const h = harness(ticketFor('t-ok', u.wallet.address, u.actor.userId, ['100', '200'], now));
  await h.executor.tick();

  assert.deepEqual(h.calls, ['claim:1', 'authorize:1', 'submit:1', 'claim:2', 'authorize:2', 'submit:2']);
  const tx = parseTransaction(sent.at(-1)!);
  assert.equal(tx.value, 200n);
  // Charged at the receipt: value + 21000 gas × price 3, per step.
  const expected = 100n + 63_000n + 200n + 63_000n;
  assert.equal(u.session().spentWei, expected);
  assert.equal(autopayRepository.ledgerTotal(u.session().id), u.session().spentWei, 'spent always equals the ledger');

  const report = autopayRepository.getResult(u.actor.userId, 't-ok') as AutopayReport;
  assert.equal(report.status, 'succeeded');
  assert.match(report.headline, /2 transactions confirmed, 42000 gas used/);
  assert.equal(report.steps[0]!.actual!.status, 'confirmed');
  assert.equal(report.steps[0]!.simulated!.gasUsed, '21000');
  assert.equal(report.totals.chargedWei, expected.toString());
  assert.equal(report.budget!.remainingWei, (1_000_000n - expected).toString());
});

test('executor: a revert — reports what was attempted, why it failed, charges only gas, releases the unsent step', async () => {
  const u = await armedUser('grace');
  const h = harness(ticketFor('t-revert', u.wallet.address, u.actor.userId, ['100', '200', '300'], now), 2);
  await h.executor.tick();

  assert.deepEqual(h.calls, ['claim:1', 'authorize:1', 'submit:1', 'claim:2', 'authorize:2', 'submit:2'], 'step 3 never sent');
  const report = autopayRepository.getResult(u.actor.userId, 't-revert')!;
  assert.equal(report.status, 'failed');
  assert.equal(report.failure!.stepIndex, 2);
  assert.equal(report.failure!.reasonCode, 'tx_reverted');
  assert.match(report.failure!.reason, /reverted/);
  assert.match(report.headline, /Failed at step 2/);
  assert.equal(report.steps[1]!.attempted.valueWei, '200');
  assert.equal(report.steps[1]!.actual!.status, 'reverted');
  assert.equal(report.steps[2]!.outcome, 'not_sent');
  // Step 1 in full, step 2 gas only (30000 × 3), step 3 released.
  assert.equal(u.session().spentWei, 100n + 63_000n + 90_000n);
  assert.equal(autopayRepository.ledgerTotal(u.session().id), u.session().spentWei);
});

test('executor: over the per-transaction limit or the budget → declined, nothing signed, report says why', async () => {
  const u = await armedUser('heidi', { budgetWei: '200000', maxTxWei: '1000' });
  const before = sent.length;
  const tooBig = harness(ticketFor('t-big', u.wallet.address, u.actor.userId, ['5000'], now));
  await tooBig.executor.tick();
  assert.equal(autopayRepository.getResult(u.actor.userId, 't-big')!.failure!.reasonCode, 'autopay_over_tx_limit');
  assert.deepEqual(tooBig.calls, ['reject:autopay_over_tx_limit']);

  const overBudget = harness(ticketFor('t-budget', u.wallet.address, u.actor.userId, ['900', '900'], now));
  await overBudget.executor.tick(); // 2 × (900 + 100000 gas reserve) > 200000
  const report = autopayRepository.getResult(u.actor.userId, 't-budget')!;
  assert.equal(report.status, 'declined');
  assert.match(report.headline, /budget/);
  assert.equal(sent.length, before);
  assert.equal(u.session().spentWei, 0n);
});

test('executor: someone else\'s ticket on my wallet address is refused', async () => {
  const u = await armedUser('ivan');
  const h = harness(ticketFor('t-other', u.wallet.address, 'not-ivan', ['1'], now));
  const before = sent.length;
  await h.executor.tick();
  assert.equal(sent.length, before);
  assert.equal(autopayRepository.getResult(u.actor.userId, 't-other')!.failure!.reasonCode, 'autopay_owner_mismatch');
});

test('a forged MAC in the database is refused by the keystore', async () => {
  const u = await armedUser('judy');
  const token = arming.tokenFor(u.actor.userId, u.session().id, now)!;
  const authMac = keystore.mintAuthorization({ tokenRaw: token, sessionId: u.session().id, ticketId: 't-forged', intentHash: `0x${'11'.repeat(32)}`, counter: 1, chainId: CHAIN, from: u.wallet.address });
  autopayRepository.claimExecution({ ticketId: 't-forged', sessionId: u.session().id, userId: u.actor.userId, expectedCounter: 0, authMac, reservations: [{ stepIndex: 1, amountWei: 1n }], now });
  execute(`UPDATE autopay_executions SET auth_mac = ?, status = 'sending' WHERE ticket_id = ?`, ['00'.repeat(32), 't-forged']);
  await assert.rejects(keystore.sendStep({
    ticketId: 't-forged', intentHash: `0x${'11'.repeat(32)}`, wallet: u.wallet, tokenRaw: token,
    request: { stepIndex: 1, chainId: CHAIN, from: u.wallet.address, to: u.actor.address, value: '1', data: '0x' },
  }), { code: 'authorization_invalid' });
  // A replay with the old counter is refused too.
  assert.equal(autopayRepository.claimExecution({ ticketId: 't-replay', sessionId: u.session().id, userId: u.actor.userId, expectedCounter: 0, authMac, reservations: [], now }), 'session_moved');
});

test('withdraw: passphrase required, own wallets only, turns autopay off', async () => {
  const u = await armedUser('ken');
  await assert.rejects(u.service.withdraw(u.actor, { chainId: CHAIN, passphrase: PASS, to: `0x${'99'.repeat(20)}` }), (e: unknown) => e instanceof AutopayError && e.code === 'destination_not_owned');
  await assert.rejects(u.service.withdraw(u.actor, { chainId: CHAIN, passphrase: 'wrong wrong wrong' }), { code: 'passphrase_invalid' });
  // The failed attempt already turned autopay off (sweeps never race a payment).
  assert.equal(u.service.status(u.actor, CHAIN).enabled, false);
  const { txHash } = await u.service.withdraw(u.actor, { chainId: CHAIN, passphrase: PASS });
  assert.match(txHash, /^0x/);
});

test('ledger and audit are append-only', () => {
  assert.throws(() => execute(`DELETE FROM autopay_ledger`));
  assert.throws(() => execute(`UPDATE autopay_ledger SET amount_wei = '0'`));
  assert.throws(() => execute(`DELETE FROM autopay_audit`));
  assert.ok(queryOne(`SELECT 1 FROM autopay_ledger WHERE kind = 'settle'`));
});

test('the reference gate sends proposals from the autopay wallet only while it is on', async () => {
  const inner: ReferenceGate = { resolveArgs: async (args) => ({ ok: true, args }), maskOutput: async (text) => text };
  const gate = withAutopayAccount(inner, { repository: autopayRepository, enabled: true, now: () => now });
  const u = await armedUser('lena');
  const scope = { userId: u.actor.userId, chatSessionId: 'chat-1', executionMode: 'autopay' as const, autopaySessionRef: u.session().id };
  const modelAccount = { type: 'eoa', address: `0x${'55'.repeat(20)}` };
  const on = await gate.resolveArgs({ chainId: CHAIN, account: modelAccount, steps: [] }, scope);
  assert.ok(on.ok);
  assert.deepEqual(on.args!['account'], { type: 'eoa', address: u.wallet.address });
  // No chain named: the one live autopay wallet is used, and the chain filled in.
  const noChain = await gate.resolveArgs({ account: modelAccount, steps: [] }, scope);
  assert.ok(noChain.ok);
  assert.equal(noChain.args!['chainId'], CHAIN);
  // Not a proposal (no steps): untouched.
  const other = await gate.resolveArgs({ chainId: CHAIN, account: modelAccount }, scope);
  assert.ok(other.ok);
  assert.deepEqual(other.args!['account'], modelAccount);
  u.service.disable(u.actor, CHAIN);
  const off = await gate.resolveArgs({ chainId: CHAIN, account: modelAccount, steps: [] }, scope);
  assert.equal(off.ok, false);
  const manual = await gate.resolveArgs({ chainId: CHAIN, account: modelAccount, steps: [] }, {userId:u.actor.userId,chatSessionId:'chat-1'});
  assert.ok(manual.ok);
  assert.deepEqual(manual.args!['account'],modelAccount);
});
