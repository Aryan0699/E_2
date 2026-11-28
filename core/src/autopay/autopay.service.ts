// autopay.service.ts
// What the signed-in user can do with autopay (HTTP routes, `user` actor only: the agent's token is refused):
//   enable (passphrase → session id, shown once) / disable, status, results, export the key, withdraw.

import { randomBytes } from 'node:crypto';
import { verifyMessage, type Hex } from 'viem';

import type { Address } from '../reference-resolver.js';
import { AutopayCryptoError } from './autopay.crypto.js';
import type { AutopayArming } from './autopay.arming.js';
import type { AutopayKeystore } from './autopay.keystore.js';
import type { AutopayReport } from './autopay.report.js';
import type { AutopayRepository, AutopayWalletRow } from './autopay.repository.js';

export interface AutopayLimits {
  readonly chainIds: readonly number[];
  readonly maxSessionMs: number;
  readonly maxBudgetWei: bigint;
  readonly maxTxWei: bigint;
  readonly revealsPerHour: number;
  /** Wrong passphrases allowed per user in `passphraseLockMs` before passphrase actions are locked. */
  readonly maxPassphraseFailures: number;
  readonly passphraseLockMs: number;
}

export type AutopayErrorCode =
  | 'chain_not_allowed'
  | 'invalid_input'
  | 'weak_passphrase'
  | 'passphrase_invalid'
  | 'passphrase_locked'
  | 'not_enabled'
  | 'challenge_invalid'
  | 'signature_invalid'
  | 'rate_limited'
  | 'destination_not_owned'
  | 'insufficient_balance'
  | 'not_found';

export class AutopayError extends Error {
  constructor(readonly code: AutopayErrorCode) {
    super(code);
    this.name = 'AutopayError';
  }
}

export interface AutopayStatus {
  readonly enabled: boolean;
  readonly chainId: number;
  readonly address: `0x${string}` | null;
  /** True once a wallet exists: turning autopay on again needs the same passphrase. */
  readonly hasPassphrase: boolean;
  readonly budgetWei: string | null;
  readonly spentWei: string | null;
  readonly remainingWei: string | null;
  readonly maxTxWei: string | null;
  readonly expiresAt: number | null;
}

export interface AutopayActor {
  readonly userId: string;
  readonly authSessionId: string;
  readonly address: Address;
}

const CHALLENGE_TTL_MS = 2 * 60_000;
const HOUR_MS = 60 * 60_000;
const MIN_PASSPHRASE = 12;

export class AutopayService {
  readonly #keystore: AutopayKeystore;
  readonly #repo: AutopayRepository;
  readonly #arming: AutopayArming;
  readonly #limits: AutopayLimits;
  readonly #listWallets: (userId: string) => readonly Address[];
  readonly #now: () => number;
  readonly #challenges = new Map<string, { userId: string; walletId: string; signer: Address; message: string; expiresAt: number }>();
  readonly #reveals = new Map<string, number[]>();
  readonly #failures = new Map<string, number[]>();

  constructor(deps: {
    keystore: AutopayKeystore;
    repository: AutopayRepository;
    arming: AutopayArming;
    limits: AutopayLimits;
    listWallets: (userId: string) => readonly Address[];
    now?: () => number;
  }) {
    this.#keystore = deps.keystore;
    this.#repo = deps.repository;
    this.#arming = deps.arming;
    this.#limits = deps.limits;
    this.#listWallets = deps.listWallets;
    this.#now = deps.now ?? Date.now;
  }

  status(actor: AutopayActor, chainId: number): AutopayStatus {
    this.#assertChain(chainId);
    const wallet = this.#repo.liveWallet(actor.userId, chainId);
    const session = wallet ? this.#repo.liveSession(wallet.id, this.#now()) : undefined;
    const remaining = session ? session.budgetWei - session.spentWei : undefined;
    return {
      enabled: session !== undefined,
      chainId,
      address: wallet?.address ?? null,
      hasPassphrase: wallet !== undefined,
      budgetWei: session?.budgetWei.toString() ?? null,
      spentWei: session?.spentWei.toString() ?? null,
      remainingWei: remaining === undefined ? null : (remaining < 0n ? 0n : remaining).toString(),
      maxTxWei: session?.maxTxWei.toString() ?? null,
      expiresAt: session?.expiresAt ?? null,
    };
  }

  /**
   * Turns autopay on. The first time, the passphrase protects a new wallet; afterwards it must match. Returns the
   * session id: the only thing that can unlock the key for signing. It is shown once and never stored.
   */
  async enable(
    actor: AutopayActor,
    input: { chainId: number; passphrase: string; budgetWei: string; maxTxWei: string; durationMs: number },
  ): Promise<{ status: AutopayStatus; sessionId: string }> {
    this.#assertChain(input.chainId);
    const budget = parseWei(input.budgetWei);
    const maxTx = parseWei(input.maxTxWei);
    if (budget === undefined || maxTx === undefined || budget <= 0n || maxTx <= 0n || maxTx > budget) {
      throw new AutopayError('invalid_input');
    }
    if (budget > this.#limits.maxBudgetWei || maxTx > this.#limits.maxTxWei) throw new AutopayError('invalid_input');
    if (!Number.isSafeInteger(input.durationMs) || input.durationMs < 60_000 || input.durationMs > this.#limits.maxSessionMs) {
      throw new AutopayError('invalid_input');
    }
    this.#assertNotLocked(actor.userId);

    let wallet = this.#repo.liveWallet(actor.userId, input.chainId);
    if (!wallet) {
      if (!strongEnough(input.passphrase)) throw new AutopayError('weak_passphrase');
      const created = await this.#keystore.createWallet(actor.userId, input.chainId, input.passphrase);
      wallet = this.#repo.walletById(created.id)!;
      this.#audit(actor.userId, wallet.id, 'wallet_created', 'ok');
    }
    const session = await this.#withPassphrase(actor.userId, wallet, 'enable', () => this.#keystore.startSession(wallet!, input.passphrase));
    const now = this.#now();
    this.#arming.disarmWallet(wallet.id);
    this.#repo.insertSession({
      id: session.sessionId,
      walletId: wallet.id,
      userId: actor.userId,
      key: session.key,
      budgetWei: budget,
      maxTxWei: maxTx,
      authSessionId: actor.authSessionId,
      now,
      expiresAt: now + input.durationMs,
    });
    this.#audit(actor.userId, wallet.id, 'enable', 'ok', `budget=${budget} maxTx=${maxTx} ms=${input.durationMs}`);
    return { status: this.status(actor, input.chainId), sessionId: session.token };
  }

  /** Turns autopay off at once: the session dies, the held token is wiped, no further step is signed. */
  disable(actor: AutopayActor, chainId: number): AutopayStatus {
    this.#assertChain(chainId);
    const wallet = this.#repo.liveWallet(actor.userId, chainId);
    if (wallet) {
      const revoked = this.#repo.revokeSessions(wallet.id, 'user_disabled', this.#now());
      this.#arming.disarmWallet(wallet.id);
      this.#audit(actor.userId, wallet.id, 'disable', 'ok', `revoked=${revoked}`);
    }
    return this.status(actor, chainId);
  }

  results(actor: AutopayActor, chainId: number, limit: number): AutopayReport[] {
    this.#assertChain(chainId);
    return this.#repo.listResults(actor.userId, chainId, Math.min(Math.max(limit, 1), 50));
  }

  result(actor: AutopayActor, ticketId: string): AutopayReport {
    const report = this.#repo.getResult(actor.userId, ticketId);
    if (!report) throw new AutopayError('not_found');
    return report;
  }

  revealChallenge(actor: AutopayActor, chainId: number): { challengeId: string; message: string; expiresAt: number } {
    this.#assertChain(chainId);
    const wallet = this.#repo.liveWallet(actor.userId, chainId);
    if (!wallet) throw new AutopayError('not_enabled');
    const now = this.#now();
    for (const [id, c] of this.#challenges) if (c.expiresAt <= now) this.#challenges.delete(id);
    const challengeId = randomBytes(24).toString('base64url');
    const expiresAt = now + CHALLENGE_TTL_MS;
    const message = [
      'Export autopay private key',
      `Autopay wallet: ${wallet.address}`,
      `Chain: ${chainId}`,
      `Requested by: ${actor.address}`,
      `Nonce: ${challengeId}`,
      `Expires: ${new Date(expiresAt).toISOString()}`,
      'Anyone with this key can spend the autopay wallet. Sign only if you started this export.',
    ].join('\n');
    this.#challenges.set(challengeId, { userId: actor.userId, walletId: wallet.id, signer: actor.address, message, expiresAt });
    return { challengeId, message, expiresAt };
  }

  /** Export: a fresh signature from the user's own wallet AND the passphrase. */
  async reveal(actor: AutopayActor, input: { challengeId: string; signature: Hex; passphrase: string }): Promise<{ address: string; privateKey: Hex }> {
    const challenge = this.#challenges.get(input.challengeId);
    this.#challenges.delete(input.challengeId);
    if (!challenge || challenge.userId !== actor.userId || challenge.signer !== actor.address || challenge.expiresAt <= this.#now()) {
      this.#audit(actor.userId, challenge?.walletId, 'reveal', 'challenge_invalid');
      throw new AutopayError('challenge_invalid');
    }
    this.#assertNotLocked(actor.userId);
    const recent = (this.#reveals.get(actor.userId) ?? []).filter((at) => at > this.#now() - HOUR_MS);
    if (recent.length >= this.#limits.revealsPerHour) {
      this.#audit(actor.userId, challenge.walletId, 'reveal', 'rate_limited');
      throw new AutopayError('rate_limited');
    }
    const valid = await verifyMessage({ address: challenge.signer, message: challenge.message, signature: input.signature }).catch(() => false);
    if (!valid) {
      this.#audit(actor.userId, challenge.walletId, 'reveal', 'signature_invalid');
      throw new AutopayError('signature_invalid');
    }
    const wallet = this.#repo.walletById(challenge.walletId);
    if (!wallet || wallet.userId !== actor.userId) throw new AutopayError('not_enabled');
    const privateKey = await this.#withPassphrase(actor.userId, wallet, 'reveal', () => this.#keystore.exportPrivateKey(wallet, input.passphrase));
    this.#reveals.set(actor.userId, [...recent, this.#now()]);
    this.#audit(actor.userId, wallet.id, 'reveal', 'ok');
    return { address: wallet.address, privateKey };
  }

  /** Sends everything back to one of the user's own wallets. Needs the passphrase; turns autopay off first. */
  async withdraw(actor: AutopayActor, input: { chainId: number; passphrase: string; to?: string | undefined }): Promise<{ txHash: Hex }> {
    this.#assertChain(input.chainId);
    const wallet = this.#repo.liveWallet(actor.userId, input.chainId);
    if (!wallet) throw new AutopayError('not_enabled');
    const to = (input.to ?? actor.address).toLowerCase() as Address;
    if (!this.#listWallets(actor.userId).map((w) => w.toLowerCase()).includes(to)) {
      this.#audit(actor.userId, wallet.id, 'withdraw', 'destination_not_owned');
      throw new AutopayError('destination_not_owned');
    }
    this.#assertNotLocked(actor.userId);
    this.#repo.revokeSessions(wallet.id, 'withdraw', this.#now());
    this.#arming.disarmWallet(wallet.id);
    try {
      const txHash = await this.#withPassphrase(actor.userId, wallet, 'withdraw', () => this.#keystore.sweep(wallet, to as `0x${string}`, input.passphrase));
      this.#audit(actor.userId, wallet.id, 'withdraw', 'ok', txHash);
      return { txHash };
    } catch (error) {
      if ((error as { code?: string }).code === 'insufficient_balance') throw new AutopayError('insufficient_balance');
      throw error;
    }
  }

  /** Runs a passphrase action; a wrong passphrase is counted, audited and reported as passphrase_invalid. */
  async #withPassphrase<T>(userId: string, wallet: AutopayWalletRow, action: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof AutopayCryptoError && error.code === 'PASSPHRASE_INVALID') {
        const now = this.#now();
        this.#failures.set(userId, [...(this.#failures.get(userId) ?? []).filter((at) => at > now - this.#limits.passphraseLockMs), now]);
        this.#audit(userId, wallet.id, action, 'passphrase_invalid');
        throw new AutopayError('passphrase_invalid');
      }
      throw error;
    }
  }

  #assertNotLocked(userId: string): void {
    const now = this.#now();
    const recent = (this.#failures.get(userId) ?? []).filter((at) => at > now - this.#limits.passphraseLockMs);
    this.#failures.set(userId, recent);
    if (recent.length >= this.#limits.maxPassphraseFailures) throw new AutopayError('passphrase_locked');
  }

  #assertChain(chainId: number): void {
    if (!this.#limits.chainIds.includes(chainId)) throw new AutopayError('chain_not_allowed');
  }

  #audit(userId: string, walletId: string | undefined, action: string, outcome: string, detail?: string): void {
    this.#repo.audit({ userId, walletId: walletId ?? null, action, outcome, ...(detail ? { detail } : {}), now: this.#now() });
  }
}

function parseWei(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(value)) return undefined;
  return BigInt(value);
}

/** At least 12 characters and not one repeated character. */
function strongEnough(passphrase: string): boolean {
  return typeof passphrase === 'string' && passphrase.length >= MIN_PASSPHRASE && passphrase.length <= 256
    && new Set(passphrase).size >= 4;
}

