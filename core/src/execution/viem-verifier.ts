import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  createPublicClient,
  http,
  isAddressEqual,
  type PublicClient,
  type Transaction,
  type TransactionReceipt,
} from 'viem';

import type { TransactionRequest } from '../domain/transaction-request.js';
import { getLogger, type Logger } from '../logger/logger.js';
import type { ExecutionVerifier, MismatchField, ReconcileEvidence, ReconcileInput, Verification, VerifyInput } from './execution.types.js';
import { receiptTokenSpending } from './token-spending.js';
import { userRpcUrl } from '../secrets/rpc-endpoints.js';

/** The read calls the verifier makes. A viem PublicClient fits this shape; tests can pass a fake. */
export type VerifierChainClient = Pick<
  PublicClient,
  'getChainId' | 'getTransaction' | 'waitForTransactionReceipt'
> & Partial<Pick<
  PublicClient,
  'getBlockNumber' | 'getBlock' | 'getTransactionCount' | 'getTransactionReceipt'
>>;

const MAX_RECONCILE_BLOCKS = 64n;

export interface ViemVerifierOptions {
  /** The client for a chain, or undefined when this host has no RPC for it. */
  readonly clientFor: (chainId: number, userId?: string) => VerifierChainClient | undefined;
  /** Blocks on top of the transaction before it counts. */
  readonly confirmations: number;
  /** How long one call waits for the receipt before answering `pending`. */
  readonly receiptTimeoutMs: number;
  readonly pollingIntervalMs?: number;
  readonly logger?: Logger;
  /**
   * The transaction actually expected on chain for this step, when it differs from the ticket's request. Autopay
   * tickets are checked as "vault → recipient" but sent as "executor → vault.executeAutopay(...)"; this maps one to the
   * other so the mined transaction is still compared field by field. Undefined = the request itself.
   */
  readonly expected?: (input: VerifyInput) => TransactionRequest | undefined;
}

/**
 * Verifies a transaction an EOA's wallet reported as sent, by reading the chain:
 *
 *   wait for the receipt (following a replacement, e.g. "speed up")
 *   → from is the ticket's account?                 no → not_for_ticket (wrong_sender)
 *   → mined after the simulated block?              no → not_for_ticket (mined_before_simulation)
 *   → chainId, to, value, data, and any nonce/gas/fees the request fixes, equal?   no → mismatch (field)
 *   → receipt status                                 success → confirmed · reverted → reverted
 *
 * Read-only: it never signs or sends.
 */
export function createViemExecutionVerifier(options: ViemVerifierOptions): ExecutionVerifier {
  const log = options.logger ?? getLogger().child({ module: 'viem-verifier' });
  return {
    async verify(input: VerifyInput): Promise<Verification> {
      const { txHash, afterBlock } = input;
      const owner = input.request.from;
      let request: TransactionRequest;
      try {
        request = options.expected?.(input) ?? input.request;
      } catch (err) {
        log.warn({ reason: 'expected_unavailable', err }, 'verification could not map the request');
        return { kind: 'unavailable', reason: 'rpc_error' };
      }
      const client = options.clientFor(request.chainId, input.userId);
      if (!client) return { kind: 'unavailable', reason: 'no_rpc_for_chain' };

      let replacement: Transaction | undefined;
      let receipt: TransactionReceipt;
      try {
        if (await client.getChainId() !== request.chainId) return { kind: 'unavailable', reason: 'rpc_wrong_chain' };
        receipt = await client.waitForTransactionReceipt({
          hash: txHash,
          confirmations: options.confirmations,
          timeout: options.receiptTimeoutMs,
          ...(options.pollingIntervalMs === undefined ? {} : { pollingInterval: options.pollingIntervalMs }),
          onReplaced: (replaced) => {
            replacement = replaced.transaction;
          },
        });
      } catch (error) {
        if (
          error instanceof WaitForTransactionReceiptTimeoutError
          || error instanceof TransactionNotFoundError
          || error instanceof TransactionReceiptNotFoundError
        ) {
          return { kind: 'pending' };
        }
        log.warn({ reason: 'rpc_error', err: error }, 'verification receipt wait failed');
        return { kind: 'unavailable', reason: 'rpc_error' };
      }

      let transaction: Transaction;
      try {
        transaction = replacement ?? await client.getTransaction({ hash: receipt.transactionHash });
      } catch (err) {
        log.warn({ reason: 'rpc_error', err }, 'verification transaction lookup failed');
        return { kind: 'unavailable', reason: 'rpc_error' };
      }

      if (!isAddressEqual(transaction.from, request.from as `0x${string}`)) {
        return { kind: 'not_for_ticket', reason: 'wrong_sender' };
      }
      if (receipt.blockNumber <= afterBlock) return { kind: 'not_for_ticket', reason: 'mined_before_simulation' };

      const mined = {
        txHash: transaction.hash,
        blockNumber: receipt.blockNumber.toString(),
        nonce: transaction.nonce,
      };
      const field = firstMismatch(transaction, request);
      if (field) return { kind: 'mismatch', field, ...mined };
      if (receipt.status !== 'success') return { kind: 'reverted', ...mined };
      return { kind: 'confirmed', ...mined, tokenSpending: receiptTokenSpending(receipt, owner) };
    },

    async reconcile(input: ReconcileInput): Promise<ReconcileEvidence> {
      const owner = input.request.from as `0x${string}`;
      let request: TransactionRequest;
      try {
        request = options.expected?.(input as VerifyInput) ?? input.request;
      } catch (err) {
        log.warn({ reason: 'expected_unavailable', err }, 'reconciliation could not map the request');
        return { kind: 'unavailable', reason: 'rpc_error' };
      }
      const client = options.clientFor(request.chainId, input.userId);
      if (!client) return { kind: 'unavailable', reason: 'no_rpc_for_chain' };
      if (!client.getBlockNumber || !client.getBlock || !client.getTransactionCount || !client.getTransactionReceipt) {
        return { kind: 'unavailable', reason: 'rpc_error' };
      }
      try {
        if (await client.getChainId() !== request.chainId) return { kind: 'unavailable', reason: 'rpc_wrong_chain' };
        const [latestBlock, latestNonce, pendingNonce] = await Promise.all([
          client.getBlockNumber(),
          client.getTransactionCount({ address: owner, blockTag: 'latest' }),
          client.getTransactionCount({ address: owner, blockTag: 'pending' }),
        ]);

        const minBlock = input.afterBlock + 1n;
        const boundedStart = latestBlock >= MAX_RECONCILE_BLOCKS ? latestBlock - (MAX_RECONCILE_BLOCKS - 1n) : 0n;
        const fromBlock = minBlock > boundedStart ? minBlock : boundedStart;

        for (let blockNum = latestBlock; blockNum >= fromBlock; blockNum -= 1n) {
          const block = await client.getBlock({ blockNumber: blockNum, includeTransactions: true });
          for (const tx of block.transactions) {
            if (typeof tx === 'string') continue;
            if (!isAddressEqual(tx.from, owner)) continue;
            if (firstMismatch(tx, request) !== undefined) continue;
            const receipt = await client.getTransactionReceipt({ hash: tx.hash });
            if (latestBlock - receipt.blockNumber + 1n < BigInt(options.confirmations)) {
              return { kind: 'pending_mempool', latestNonce, pendingNonce, latestBlock: latestBlock.toString() };
            }
            // Equal calldata, recipient and value are not a unique attempt identifier. Without a pinned nonce,
            // an unrelated identical transfer could be mistaken for the wallet request being reconciled.
            if (request.nonce === undefined) {
              return { kind: 'possible_match', txHash: tx.hash, blockNumber: receipt.blockNumber.toString() };
            }
            const mined = { txHash: tx.hash, blockNumber: receipt.blockNumber.toString(), nonce: tx.nonce };
            return {
              kind: 'found',
              verification: receipt.status === 'success'
                ? { kind: 'confirmed', ...mined, tokenSpending: receiptTokenSpending(receipt, owner) }
                : { kind: 'reverted', ...mined },
            };
          }
          if (blockNum === 0n) break;
        }

        if (pendingNonce > latestNonce || (request.nonce !== undefined && pendingNonce > Number(request.nonce))) {
          return { kind: 'pending_mempool', latestNonce, pendingNonce, latestBlock: latestBlock.toString() };
        }
        return {
          kind: 'not_found',
          latestNonce,
          pendingNonce,
          scannedFromBlock: (fromBlock <= latestBlock ? fromBlock : latestBlock).toString(),
          scannedToBlock: latestBlock.toString(),
        };
      } catch (err) {
        log.warn({ reason: 'rpc_error', err }, 'reconciliation failed');
        return { kind: 'unavailable', reason: 'rpc_error' };
      }
    },
  };
}

/** The first field where the mined transaction differs from the request, or undefined when it matches. */
export function firstMismatch(transaction: Transaction, request: TransactionRequest): MismatchField | undefined {
  if (transaction.chainId !== request.chainId) return 'chain_id';
  if (!transaction.to || !isAddressEqual(transaction.to, request.to as `0x${string}`)) return 'to';
  if (transaction.value !== BigInt(request.value)) return 'value';
  if (transaction.input.toLowerCase() !== request.data.toLowerCase()) return 'data';
  if (request.nonce !== undefined && BigInt(transaction.nonce) !== BigInt(request.nonce)) return 'nonce';
  if (request.gas !== undefined && transaction.gas !== BigInt(request.gas)) return 'gas';
  if (request.maxFeePerGas !== undefined && transaction.maxFeePerGas !== BigInt(request.maxFeePerGas)) {
    return 'max_fee_per_gas';
  }
  if (
    request.maxPriorityFeePerGas !== undefined
    && transaction.maxPriorityFeePerGas !== BigInt(request.maxPriorityFeePerGas)
  ) {
    return 'max_priority_fee_per_gas';
  }
  return undefined;
}

/** Builds a verifier whose clients come from the RPC URL configured for each chain (config.execution). */
export function createConfiguredExecutionVerifier(config: {
  readonly rpcUrls: Readonly<Record<number, string>>;
  readonly confirmations: number;
  readonly receiptTimeoutMs: number;
  readonly rpcTimeoutMs: number;
}, expected?: ViemVerifierOptions['expected']): ExecutionVerifier {
  const clients = new Map<string, VerifierChainClient>();
  return createViemExecutionVerifier({
    ...(expected ? { expected } : {}),
    confirmations: config.confirmations,
    receiptTimeoutMs: config.receiptTimeoutMs,
    clientFor: (chainId, userId) => {
      const url = userRpcUrl(chainId, config.rpcUrls[chainId], userId);
      if (url === undefined) return undefined;
      const cacheKey = `${chainId}:${url}`;
      const cached = clients.get(cacheKey);
      if (cached) return cached;
      const client = createPublicClient({ transport: http(url, { timeout: config.rpcTimeoutMs, retryCount: 1 }) });
      clients.set(cacheKey, client);
      return client;
    },
  });
}
