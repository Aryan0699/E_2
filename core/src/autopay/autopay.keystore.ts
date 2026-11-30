// autopay.keystore.ts
// The only holder of AutopayCrypto, and the only code that signs with an autopay key. Lives in the core HTTP process
// only: the agent, the LLM and the MCP tool server never import it.
//
// Signing needs, all at once: the master key (credential store), the user's session token (held in memory only,
// from the user's own message), a claimed execution whose one-time MAC (keyed by master key ‖ token) matches, and a
// live session. Export and withdraw need the user's passphrase instead.

import { randomUUID } from 'node:crypto';
import { createPublicClient, http, type Hex, type PublicClient, type TransactionReceipt } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import type { TransactionRequest } from '../domain/transaction-request.js';
import {
  AutopayCrypto,
  AutopayCryptoError,
  newSessionToken,
  safeEqualHex,
  type SessionIds,
  type SessionKeyRecord,
  type WalletIds,
} from './autopay.crypto.js';
import type { AutopayRepository, AutopayWalletRow } from './autopay.repository.js';

export type AutopayKeystoreErrorCode =
  | 'no_rpc_for_chain'
  | 'authorization_invalid'
  | 'session_inactive'
  | 'request_mismatch'
  | 'over_tx_limit'
  | 'insufficient_balance'
  | 'insufficient_funds'
  | 'nonce_conflict'
  | 'rpc_error';

export class AutopayKeystoreError extends Error {
  constructor(readonly code: AutopayKeystoreErrorCode, options?: { cause?: unknown }) {
    super(code, options);
    this.name = 'AutopayKeystoreError';
  }
}

type ChainClient = Pick<
  PublicClient,
  'getTransactionCount' | 'estimateGas' | 'estimateFeesPerGas' | 'sendRawTransaction' | 'getBalance' | 'getTransactionReceipt'
>;

export interface AutopayKeystoreOptions {
  readonly crypto: AutopayCrypto;
  readonly repository: AutopayRepository;
  readonly rpcUrls: Readonly<Record<number, string>>;
  readonly rpcTimeoutMs: number;
  readonly now?: () => number;
  readonly clientFor?: (chainId: number) => ChainClient;
}

export const walletIds = (wallet: Pick<AutopayWalletRow, 'id' | 'userId' | 'address' | 'chainId'>): WalletIds => ({
  walletId: wallet.id,
  userId: wallet.userId,
  address: wallet.address,
  chainId: wallet.chainId,
});

export class AutopayKeystore {
  readonly #crypto: AutopayCrypto;
  readonly #repo: AutopayRepository;
  readonly #now: () => number;
  readonly #clientFor: (chainId: number) => ChainClient;

  constructor(options: AutopayKeystoreOptions) {
    this.#crypto = options.crypto;
    this.#repo = options.repository;
    this.#now = options.now ?? Date.now;
    const clients = new Map<number, PublicClient>();
    this.#clientFor = options.clientFor ?? ((chainId) => {
      const url = options.rpcUrls[chainId];
      if (!url) throw new AutopayKeystoreError('no_rpc_for_chain');
      let client = clients.get(chainId);
      if (!client) {
        client = createPublicClient({ transport: http(url, { timeout: options.rpcTimeoutMs, retryCount: 0 }) });
        clients.set(chainId, client);
      }
      return client;
    });
  }

  /** A fresh key, encrypted under (master key ‖ passphrase). Returns public facts only. */
  async createWallet(userId: string, chainId: number, passphrase: string): Promise<{ id: string; address: `0x${string}` }> {
    const id = randomUUID();
    const hex = generatePrivateKey();
    const raw = Buffer.from(hex.slice(2), 'hex');
    try {
      const address = privateKeyToAccount(hex).address.toLowerCase() as `0x${string}`;
      const key = await this.#crypto.sealWalletKey(raw, passphrase, { walletId: id, userId, address, chainId });
      this.#repo.insertWallet({ id, userId, chainId, address, key, now: this.#now() });
      return { id, address };
    } finally {
      raw.fill(0);
    }
  }

  /**
   * Checks the passphrase and makes a new session: a token for the user, and the wallet's data key wrapped under it.
   * The token is returned once and never stored.
   */
  async startSession(wallet: AutopayWalletRow, passphrase: string): Promise<{ token: string; sessionId: string; key: SessionKeyRecord }> {
    const fresh = newSessionToken();
    try {
      const ids: SessionIds = { ...walletIds(wallet), sessionId: fresh.sessionId };
      const key = await this.#crypto.wrapForSession(wallet.key, passphrase, ids, fresh.raw);
      return { token: fresh.token, sessionId: fresh.sessionId, key };
    } finally {
      fresh.raw.fill(0);
    }
  }

  /** The one-time authorization for one ticket at one counter value. Needs the session token. */
  mintAuthorization(input: {
    tokenRaw: Buffer; sessionId: string; ticketId: string; intentHash: string; counter: number; chainId: number; from: string;
  }): string {
    return this.#crypto.macWithToken(input.tokenRaw, input.sessionId, [
      'autopay-exec/v2', input.sessionId, input.ticketId, input.intentHash.toLowerCase(), String(input.counter),
      String(input.chainId), input.from.toLowerCase(),
    ].join('|'));
  }

  /** Signs and broadcasts one step of a claimed ticket. Every check is repeated here against the database. */
  async sendStep(input: {
    ticketId: string; intentHash: string; wallet: AutopayWalletRow; request: TransactionRequest; tokenRaw: Buffer;
  }): Promise<Hex> {
    const { wallet, request } = input;
    const execution = this.#repo.getExecution(input.ticketId);
    if (!execution || execution.userId !== wallet.userId || execution.status !== 'sending') {
      throw new AutopayKeystoreError('authorization_invalid');
    }
    const session = this.#repo.sessionById(execution.sessionId);
    const now = this.#now();
    if (!session || session.walletId !== wallet.id || session.revokedAt !== null || session.expiresAt <= now) {
      throw new AutopayKeystoreError('session_inactive');
    }
    let expected: string;
    try {
      expected = this.mintAuthorization({
        tokenRaw: input.tokenRaw, sessionId: session.id, ticketId: input.ticketId, intentHash: input.intentHash,
        counter: execution.counter, chainId: wallet.chainId, from: wallet.address,
      });
    } catch {
      throw new AutopayKeystoreError('authorization_invalid');
    }
    if (!safeEqualHex(expected, execution.authMac)) throw new AutopayKeystoreError('authorization_invalid');
    if (request.from.toLowerCase() !== wallet.address || request.chainId !== wallet.chainId) {
      throw new AutopayKeystoreError('request_mismatch');
    }
    const value = BigInt(request.value);
    if (value > session.maxTxWei) throw new AutopayKeystoreError('over_tx_limit');

    const ids: SessionIds = { ...walletIds(wallet), sessionId: session.id };
    return this.#signAndSend(wallet, {
      chainId: request.chainId,
      to: request.to as Hex,
      value,
      data: request.data as Hex,
      ...(request.nonce === undefined ? {} : { nonce: Number(request.nonce) }),
      ...(request.gas === undefined ? {} : { gas: BigInt(request.gas) }),
      ...(request.maxFeePerGas === undefined ? {} : {
        maxFeePerGas: BigInt(request.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(request.maxPriorityFeePerGas!),
      }),
    }, (use) => this.#crypto.withKeyByToken(wallet.key, session.key, input.tokenRaw, ids, use));
  }

  /** The mined receipt, for the result report and to charge the actual gas. Undefined if not found. */
  async receipt(chainId: number, txHash: Hex): Promise<TransactionReceipt | undefined> {
    try {
      return await this.#clientFor(chainId).getTransactionReceipt({ hash: txHash });
    } catch {
      return undefined;
    }
  }

  /** Sweeps the whole balance (less gas) to `to`. Needs the passphrase. The caller checks `to` is the owner's. */
  async sweep(wallet: AutopayWalletRow, to: `0x${string}`, passphrase: string): Promise<Hex> {
    const client = this.#clientFor(wallet.chainId);
    const balance = await client.getBalance({ address: wallet.address });
    const fees = await client.estimateFeesPerGas();
    const gas = 21_000n;
    const cost = gas * fees.maxFeePerGas!;
    if (balance <= cost) throw new AutopayKeystoreError('insufficient_balance');
    return this.#signAndSend(wallet, {
      chainId: wallet.chainId, to, value: balance - cost, data: '0x', gas,
      maxFeePerGas: fees.maxFeePerGas!, maxPriorityFeePerGas: fees.maxPriorityFeePerGas!,
    }, (use) => this.#crypto.withKeyByPassphrase(wallet.key, passphrase, walletIds(wallet), use));
  }

  /** The private key for the owner's export screen. Needs the passphrase. */
  async exportPrivateKey(wallet: AutopayWalletRow, passphrase: string): Promise<Hex> {
    return this.#crypto.withKeyByPassphrase(wallet.key, passphrase, walletIds(wallet), (raw) => checkedHex(raw, wallet));
  }

  async #signAndSend(
    wallet: AutopayWalletRow,
    tx: { chainId: number; to: Hex; value: bigint; data: Hex; nonce?: number; gas?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint },
    openKey: <T>(use: (raw: Buffer) => Promise<T> | T) => Promise<T>,
  ): Promise<Hex> {
    const client = this.#clientFor(wallet.chainId);
    let serialized: Hex;
    try {
      // Everything the chain decides is read before the key is opened: it is in memory for one signature only.
      const nonce = tx.nonce ?? await client.getTransactionCount({ address: wallet.address, blockTag: 'pending' });
      const gas = tx.gas ?? await client.estimateGas({ account: wallet.address, to: tx.to, value: tx.value, data: tx.data });
      let { maxFeePerGas, maxPriorityFeePerGas } = tx;
      if (maxFeePerGas === undefined || maxPriorityFeePerGas === undefined) {
        const fees = await client.estimateFeesPerGas();
        maxFeePerGas = fees.maxFeePerGas!;
        maxPriorityFeePerGas = fees.maxPriorityFeePerGas!;
      }
      serialized = await openKey((raw) => privateKeyToAccount(checkedHex(raw, wallet)).signTransaction({
        type: 'eip1559', chainId: tx.chainId, to: tx.to, value: tx.value, data: tx.data, nonce, gas, maxFeePerGas, maxPriorityFeePerGas,
      }));
      return await client.sendRawTransaction({ serializedTransaction: serialized });
    } catch (error) {
      throw classify(error);
    }
  }
}

function checkedHex(raw: Buffer, wallet: AutopayWalletRow): Hex {
  const hex = `0x${raw.toString('hex')}` as Hex;
  if (privateKeyToAccount(hex).address.toLowerCase() !== wallet.address) throw new AutopayCryptoError('KEY_ADDRESS_MISMATCH');
  return hex;
}

/** Node errors → stable codes, so the report can say why. Our own errors pass through. */
function classify(error: unknown): Error {
  if (error instanceof AutopayKeystoreError || error instanceof AutopayCryptoError) return error;
  const text = `${(error as { shortMessage?: string })?.shortMessage ?? ''} ${(error as Error)?.message ?? ''}`.toLowerCase();
  if (text.includes('insufficient funds') || text.includes('exceeds the balance')) return new AutopayKeystoreError('insufficient_funds', { cause: error });
  if (text.includes('nonce')) return new AutopayKeystoreError('nonce_conflict', { cause: error });
  return new AutopayKeystoreError('rpc_error', { cause: error });
}
