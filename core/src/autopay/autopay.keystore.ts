// autopay.keystore.ts
// The only holder of AutopayCrypto, and the only code that signs with an Autopay EXECUTOR key. Core HTTP process
// only: the agent, the LLM and the MCP tool server never import it.
//
// The executor key holds no user funds (gas only). The ONLY transaction it ever signs is
// `executeAutopay(...)` on the user's own AutopayVault, which the contract bounds by the owner's hard policy.
// There is no export, sweep or arbitrary-send path.

import { createPublicClient, decodeFunctionData, http, isAddressEqual, type Hex, type PublicClient, type TransactionReceipt } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import type { TransactionRequest } from '../domain/transaction-request.js';
import { AutopayCrypto, AutopayCryptoError, type ExecutorIds, type ExecutorKeyRecord } from './autopay.crypto.js';
import type { AutopayVaultRow } from './autopay.repository.js';
import { vaultArtifact } from './vault/vault.artifact.js';

export type AutopayKeystoreErrorCode =
  | 'no_rpc_for_chain'
  | 'not_a_vault_call'
  | 'vault_inactive'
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
  'getTransactionCount' | 'estimateGas' | 'estimateFeesPerGas' | 'sendRawTransaction' | 'getTransactionReceipt'
>;

export interface AutopayKeystoreOptions {
  readonly crypto: AutopayCrypto;
  readonly rpcUrls: Readonly<Record<number, string>>;
  readonly rpcTimeoutMs: number;
  readonly clientFor?: (chainId: number) => ChainClient;
}

export const executorIds = (vault: Pick<AutopayVaultRow, 'id' | 'userId' | 'executorAddress' | 'chainId'>): ExecutorIds => ({
  recordId: vault.id,
  userId: vault.userId,
  address: vault.executorAddress,
  chainId: vault.chainId,
});

export class AutopayKeystore {
  readonly #crypto: AutopayCrypto;
  readonly #clientFor: (chainId: number) => ChainClient;

  constructor(options: AutopayKeystoreOptions) {
    this.#crypto = options.crypto;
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

  /** A fresh executor key, sealed under the master key. Returns public facts and ciphertext only. */
  createExecutor(input: { recordId: string; userId: string; chainId: number }): { address: `0x${string}`; key: ExecutorKeyRecord } {
    const hex = generatePrivateKey();
    const raw = Buffer.from(hex.slice(2), 'hex');
    try {
      const address = privateKeyToAccount(hex).address.toLowerCase() as `0x${string}`;
      const key = this.#crypto.sealExecutorKey(raw, { recordId: input.recordId, userId: input.userId, address, chainId: input.chainId });
      return { address, key };
    } finally {
      raw.fill(0);
    }
  }

  /**
   * Signs and broadcasts one executor → vault.executeAutopay(...) transaction. Refuses anything else: a different
   * sender, a different target than this user's active vault, or any other function.
   */
  async sendVaultCall(vault: AutopayVaultRow, tx: TransactionRequest): Promise<Hex> {
    if (vault.status !== 'active' || !vault.vaultAddress) throw new AutopayKeystoreError('vault_inactive');
    if (tx.chainId !== vault.chainId || !isAddressEqual(tx.from as Hex, vault.executorAddress)
      || !isAddressEqual(tx.to as Hex, vault.vaultAddress) || BigInt(tx.value) !== 0n) {
      throw new AutopayKeystoreError('not_a_vault_call');
    }
    try {
      if (decodeFunctionData({ abi: vaultArtifact().abi, data: tx.data as Hex }).functionName !== 'executeAutopay') {
        throw new AutopayKeystoreError('not_a_vault_call');
      }
    } catch (error) {
      if (error instanceof AutopayKeystoreError) throw error;
      throw new AutopayKeystoreError('not_a_vault_call');
    }

    const client = this.#clientFor(vault.chainId);
    try {
      // Everything the chain decides is read before the key is opened: it is in memory for one signature only.
      const nonce = await client.getTransactionCount({ address: vault.executorAddress, blockTag: 'pending' });
      const gas = await client.estimateGas({ account: vault.executorAddress, to: vault.vaultAddress, value: 0n, data: tx.data as Hex });
      const fees = await client.estimateFeesPerGas();
      const serialized = await this.#crypto.withExecutorKey(vault.key, executorIds(vault), (raw) => {
        const hex = `0x${raw.toString('hex')}` as Hex;
        const account = privateKeyToAccount(hex);
        if (account.address.toLowerCase() !== vault.executorAddress) throw new AutopayCryptoError('KEY_ADDRESS_MISMATCH');
        return account.signTransaction({
          type: 'eip1559', chainId: vault.chainId, to: vault.vaultAddress!, value: 0n, data: tx.data as Hex, nonce,
          gas: gas + gas / 5n, maxFeePerGas: fees.maxFeePerGas!, maxPriorityFeePerGas: fees.maxPriorityFeePerGas!,
        });
      });
      return await client.sendRawTransaction({ serializedTransaction: serialized });
    } catch (error) {
      throw classify(error);
    }
  }

  /** The mined receipt, for the result report. Undefined if not found. */
  async receipt(chainId: number, txHash: Hex): Promise<TransactionReceipt | undefined> {
    try {
      return await this.#clientFor(chainId).getTransactionReceipt({ hash: txHash });
    } catch {
      return undefined;
    }
  }
}

/** Node errors → stable codes, so the report can say why. Our own errors pass through. */
function classify(error: unknown): Error {
  if (error instanceof AutopayKeystoreError || error instanceof AutopayCryptoError) return error;
  const text = `${(error as { shortMessage?: string })?.shortMessage ?? ''} ${(error as Error)?.message ?? ''}`.toLowerCase();
  if (text.includes('insufficient funds') || text.includes('exceeds the balance')) return new AutopayKeystoreError('insufficient_funds', { cause: error });
  if (text.includes('nonce')) return new AutopayKeystoreError('nonce_conflict', { cause: error });
  return new AutopayKeystoreError('rpc_error', { cause: error });
}
