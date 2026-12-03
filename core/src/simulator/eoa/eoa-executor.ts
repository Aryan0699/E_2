import {
  TransactionReceiptNotFoundError,
  erc20Abi,
  parseEventLogs,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
  type TestClient,
  type WalletClient,
} from 'viem';

import type { ExecutionIntent, ExecutionStep } from '../../domain/execution-intent.js';
import { classifyRejection, classifyRevert, type FailureReason } from './failure-reasons.js';
import { SimulatorError } from '../simulator.errors.js';
import { getLogger, type Logger } from '../../logger/logger.js';

const DEFAULT_RECEIPT_TIMEOUT_MS = 60_000;
const DEFAULT_RECEIPT_POLL_INTERVAL_MS = 50;

export type EoaStepStatus = 'success' | 'reverted' | 'rejected' | 'not_run';

export type EoaStepReasonCode = FailureReason;

/** A raw receipt log, as returned by the node. */
export interface EoaLog {
  readonly address: Address;
  readonly topics: readonly Hex[];
  readonly data: Hex;
}

/** A decoded ERC-20 Transfer event, as emitted. Events can lie: balances are the source of truth. */
export interface TokenTransfer {
  readonly token: Address;
  readonly from: Address;
  readonly to: Address;
  readonly value: bigint;
}

export type TransferLog = TokenTransfer | (Omit<TokenTransfer, 'token'> & { readonly kind: 'native' });

export interface EoaStepExecution {
  readonly index: number;
  readonly kind: ExecutionStep['kind'];
  readonly status: EoaStepStatus;
  readonly reasonCode: EoaStepReasonCode | null;
  readonly txHash?: Hash;
  readonly gasUsed?: bigint;
  readonly effectiveGasPrice?: bigint;
  readonly gasLimit?: bigint;
  readonly maxFeePerGas?: bigint;
  readonly maxPriorityFeePerGas?: bigint;
  /** Asset transfer logs emitted by a successful step. */
  readonly transfers?: readonly TransferLog[];
  readonly durationMs: number;
}

export interface EoaExecutionResult {
  readonly steps: readonly EoaStepExecution[];
}

export interface EoaTransactionRequest {
  readonly account: Address;
  readonly to: Address;
  readonly value: bigint;
  readonly data?: Hex;
  readonly gas?: bigint;
  readonly maxFeePerGas?: bigint;
  readonly maxPriorityFeePerGas?: bigint;
  readonly nonce: number;
}

export interface EoaReceipt {
  readonly status: 'success' | 'reverted';
  readonly blockNumber: bigint;
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  readonly logs: readonly EoaLog[];
}

export interface EoaTransactionDetails {
  readonly gas: bigint;
  readonly maxFeePerGas: bigint | null;
  readonly maxPriorityFeePerGas: bigint | null;
  readonly gasPrice: bigint | null;
}

export interface EoaExecutionClient {
  impersonateAccount(address: Address): Promise<void>;
  stopImpersonatingAccount(address: Address): Promise<void>;
  getAutomine(): Promise<boolean>;
  getPendingNonce(address: Address): Promise<number>;
  sendTransaction(request: EoaTransactionRequest): Promise<Hash>;
  mineBlock(): Promise<void>;
  getTransactionReceipt(hash: Hash): Promise<EoaReceipt | null>;
  getTransaction(hash: Hash): Promise<EoaTransactionDetails>;
  dropTransaction(hash: Hash): Promise<void>;
  /** Read-only re-run of a request at a block; rejects with the node's error when the call reverts. */
  replayCall(request: EoaTransactionRequest, blockNumber: bigint): Promise<void>;
  /**
   * True when the account is a contract (not an EOA, and not an EIP-7702 delegated EOA). Such an account cannot pay
   * gas on the real chain (e.g. an Autopay vault: its executor pays), so its steps are simulated gas-free.
   */
  isContractAccount?(address: Address): Promise<boolean>;
  /** Makes the next block's base fee 0, so a gas-free (fee 0) transaction can be mined on the fork. */
  zeroNextBaseFee?(): Promise<void>;
}

export interface EoaExecutorOptions {
  readonly receiptTimeoutMs?: number;
  readonly receiptPollIntervalMs?: number;
  readonly logger?: Logger;
}

export interface ViemEoaClients {
  readonly publicClient: PublicClient;
  readonly testClient: TestClient<'anvil'>;
  readonly walletClient: WalletClient;
}

/** Adapts viem clients to the narrow EOA executor boundary. */
export function eoaExecutionClientFromViem(clients: ViemEoaClients): EoaExecutionClient {
  const { publicClient, testClient, walletClient } = clients;
  return {
    impersonateAccount: (address) => testClient.impersonateAccount({ address }),
    stopImpersonatingAccount: (address) => testClient.stopImpersonatingAccount({ address }),
    getAutomine: () => testClient.getAutomine(),
    getPendingNonce: (address) => publicClient.getTransactionCount({
      address,
      blockTag: 'pending',
    }),
    sendTransaction: (request) => walletClient.sendTransaction({
      ...request,
      chain: null,
    }),
    mineBlock: async () => {
      await testClient.mine({ blocks: 1 });
    },
    isContractAccount: async (address) => {
      const code = (await publicClient.getCode({ address }))?.toLowerCase() ?? '0x';
      return code !== '0x' && !code.startsWith('0xef0100');
    },
    zeroNextBaseFee: () => testClient.setNextBlockBaseFeePerGas({ baseFeePerGas: 0n }),
    getTransactionReceipt: async (hash) => {
      try {
        const receipt = await publicClient.getTransactionReceipt({ hash });
        return {
          status: receipt.status,
          blockNumber: receipt.blockNumber,
          gasUsed: receipt.gasUsed,
          effectiveGasPrice: receipt.effectiveGasPrice,
          logs: receipt.logs.map((log) => ({
            address: log.address,
            topics: log.topics,
            data: log.data,
          })),
        };
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
    },
    getTransaction: async (hash) => {
      const transaction = await publicClient.getTransaction({ hash });
      return {
        gas: transaction.gas,
        maxFeePerGas: transaction.maxFeePerGas ?? null,
        maxPriorityFeePerGas: transaction.maxPriorityFeePerGas ?? null,
        gasPrice: transaction.gasPrice ?? null,
      };
    },
    dropTransaction: async (hash) => {
      await testClient.dropTransaction({ hash });
    },
    replayCall: async (request, blockNumber) => {
      await publicClient.call({
        account: request.account,
        to: request.to,
        value: request.value,
        ...(request.data === undefined ? {} : { data: request.data }),
        ...(request.gas === undefined ? {} : { gas: request.gas }),
        blockNumber,
      });
    },
  };
}

export class EoaExecutor {
  readonly #client: EoaExecutionClient;
  readonly #receiptTimeoutMs: number;
  readonly #receiptPollIntervalMs: number;
  readonly #logger: Logger;

  constructor(client: EoaExecutionClient, options: EoaExecutorOptions = {}) {
    this.#client = client;
    this.#logger = (options.logger ?? getLogger()).child({ module: 'simulator.eoa-executor' });
    this.#receiptTimeoutMs = positiveInteger(
      options.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS,
      'The receipt timeout',
    );
    this.#receiptPollIntervalMs = positiveInteger(
      options.receiptPollIntervalMs ?? DEFAULT_RECEIPT_POLL_INTERVAL_MS,
      'The receipt poll interval',
    );
  }

  async execute(intent: ExecutionIntent): Promise<EoaExecutionResult> {
    return this.#impersonating(intent, async (account, automine) => ({
      steps: await this.#executeSteps(account, intent.steps, automine),
    }));
  }

  /**
   * Runs only step `stepIndex` (1-based) on top of whatever the fork already holds. Used by simulation sessions,
   * where steps 1..N-1 already ran on the same private fork. The caller guarantees the order.
   */
  async executeStep(intent: ExecutionIntent, stepIndex: number): Promise<EoaStepExecution> {
    const step = intent.steps[stepIndex - 1];
    if (!Number.isSafeInteger(stepIndex) || step === undefined) {
      throw new SimulatorError(
        'INVALID_INTENT',
        'validation',
        'The requested step does not exist in the execution intent.',
      );
    }
    return this.#impersonating(intent, async (account, automine) => {
      const started = performance.now();
      const result = await this.#executeStep(account, step, stepIndex, automine);
      return { ...result, durationMs: Math.round(performance.now() - started) };
    });
  }

  async #impersonating<T>(
    intent: ExecutionIntent,
    operation: (account: Address, automine: boolean) => Promise<T>,
  ): Promise<T> {
    if (intent.account.type !== 'eoa') {
      throw new SimulatorError(
        'INVALID_INTENT',
        'validation',
        'The EOA executor requires an EOA execution account.',
      );
    }

    const account = intent.account.address.toLowerCase() as Address;
    let impersonating = false;
    let executionFailed = false;
    let executionError: unknown;
    let result: T | undefined;

    try {
      const automine = await this.#client.getAutomine();
      await this.#client.impersonateAccount(account);
      impersonating = true;
      result = await operation(account, automine);
    } catch (error) {
      executionFailed = true;
      executionError = error;
    }

    if (impersonating) {
      try {
        await this.#client.stopImpersonatingAccount(account);
      } catch (cleanupError) {
        throw new SimulatorError(
          'EXECUTION_FAILED',
          'execution',
          'The simulator could not clean up EOA impersonation.',
          {
            cause: executionFailed
              ? new AggregateError([executionError, cleanupError], 'Execution and cleanup both failed.')
              : cleanupError,
          },
        );
      }
    }

    if (executionFailed) {
      if (executionError instanceof SimulatorError) throw executionError;
      throw new SimulatorError(
        'EXECUTION_FAILED',
        'execution',
        'The simulator could not execute the EOA transaction plan.',
        { cause: executionError },
      );
    }
    return result as T;
  }

  async #executeSteps(
    account: Address,
    steps: readonly ExecutionStep[],
    automine: boolean,
  ): Promise<EoaStepExecution[]> {
    const results: EoaStepExecution[] = [];
    let stopped = false;

    this.#logger.debug(
      {
        account,
        stepsCount: steps.length,
        steps: steps.map((s, i) => ({
          index: i + 1,
          kind: s.kind,
          to: s.to,
          value: s.value,
          dataLength: 'data' in s && s.data ? s.data.length : 0,
        })),
      },
      'starting simulation of steps',
    );

    for (const [offset, step] of steps.entries()) {
      const index = offset + 1;
      if (stopped) {
        this.#logger.debug({ index, kind: step.kind }, 'step skipped because earlier step failed');
        results.push(notRunStep(index, step.kind));
        continue;
      }

      const started = performance.now();
      const result = await this.#executeStep(account, step, index, automine);
      const durationMs = Math.round(performance.now() - started);
      results.push({ ...result, durationMs });
      this.#logger.debug(
        {
          index,
          kind: step.kind,
          status: result.status,
          reasonCode: result.reasonCode,
          txHash: result.txHash,
          gasUsed: result.gasUsed ? result.gasUsed.toString() : undefined,
          durationMs,
        },
        'completed step simulation',
      );
      if (result.status !== 'success') stopped = true;
    }
    return results;
  }

  async #executeStep(
    account: Address,
    step: ExecutionStep,
    index: number,
    automine: boolean,
  ): Promise<Omit<EoaStepExecution, 'durationMs'>> {
    const expectedNonce = await this.#client.getPendingNonce(account);
    const requestedNonce = parseRequestedNonce(step.nonce);
    if (requestedNonce === 'out_of_range') {
      return failedStep(index, step.kind, 'nonce_out_of_range');
    }
    if (requestedNonce !== undefined && requestedNonce !== expectedNonce) {
      return failedStep(index, step.kind, 'nonce_mismatch');
    }

    this.#logger.debug(
      {
        step: index,
        kind: step.kind,
        to: step.to,
        value: step.value,
        nonce: requestedNonce ?? expectedNonce,
        calldataPreview: 'data' in step && step.data ? `${step.data.slice(0, 10)}... (${step.data.length} chars)` : undefined,
      },
      'dispatching transaction to fork',
    );

    let request = buildTransactionRequest(account, step, requestedNonce ?? expectedNonce);
    // A contract account (an Autopay vault) never pays gas on the real chain: its executor does. Simulate gas-free
    // so the account's balance change is exactly the payment, and a token-only vault is not refused for lacking ETH.
    if (this.#client.isContractAccount && this.#client.zeroNextBaseFee && await this.#client.isContractAccount(account)) {
      await this.#client.zeroNextBaseFee();
      request = { ...request, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
    }
    let hash: Hash;
    try {
      hash = await this.#client.sendTransaction(request);
      this.#logger.debug({ step: index, txHash: hash }, 'transaction sent to fork, waiting for receipt');
    } catch (error) {
      // The error text is used only to pick a fixed category; it is discarded here.
      const reason = classifyRejection(error, step.kind);
      this.#logger.debug({ step: index, reason }, 'transaction rejected by fork');
      return failedStep(index, step.kind, reason);
    }

    if (!automine) await this.#client.mineBlock();
    const receipt = await this.#waitForReceipt(hash);
    if (!receipt) {
      this.#logger.debug({ step: index, txHash: hash }, 'receipt timed out on fork');
      await this.#client.dropTransaction(hash).catch(() => undefined);
      return {
        ...failedStep(index, step.kind, 'receipt_timeout'),
        txHash: hash,
      };
    }

    const transaction = await this.#client.getTransaction(hash);
    const maxFeePerGas = transaction.maxFeePerGas ?? transaction.gasPrice ?? undefined;
    const maxPriorityFeePerGas = transaction.maxPriorityFeePerGas
      ?? transaction.gasPrice
      ?? undefined;
    const reasonCode = receipt.status === 'reverted'
      ? await this.#revertReason(request, step.kind, receipt.blockNumber)
      : null;
    const transfers = receipt.status === 'success' ? decodeTransferLogs(receipt.logs) : [];

    this.#logger.debug(
      {
        step: index,
        status: receipt.status,
        blockNumber: receipt.blockNumber.toString(),
        gasUsed: receipt.gasUsed.toString(),
        logsCount: receipt.logs.length,
        transfersCount: transfers.length,
        ...(reasonCode ? { reasonCode } : {}),
      },
      'step receipt received from fork',
    );
    return {
      index,
      kind: step.kind,
      status: receipt.status,
      reasonCode,
      txHash: hash,
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.effectiveGasPrice,
      gasLimit: transaction.gas,
      ...(maxFeePerGas === undefined ? {} : { maxFeePerGas }),
      ...(maxPriorityFeePerGas === undefined ? {} : { maxPriorityFeePerGas }),
      transfers,
    };
  }

  /**
   * A receipt carries no revert reason. Re-run the call read-only on the state just before the step's block
   * (earlier steps included) to choose a category.
   */
  async #revertReason(
    request: EoaTransactionRequest,
    kind: ExecutionStep['kind'],
    blockNumber: bigint,
  ): Promise<FailureReason> {
    if (blockNumber === 0n) return 'out_of_gas_or_unknown';
    try {
      await this.#client.replayCall(request, blockNumber - 1n);
      return classifyRevert(undefined, kind);
    } catch (replayError) {
      return classifyRevert(replayError, kind);
    }
  }

  async #waitForReceipt(hash: Hash): Promise<EoaReceipt | null> {
    const deadline = Date.now() + this.#receiptTimeoutMs;
    for (;;) {
      const receipt = await this.#client.getTransactionReceipt(hash);
      if (receipt) return receipt;
      if (Date.now() >= deadline) return null;
      await delay(Math.min(this.#receiptPollIntervalMs, Math.max(0, deadline - Date.now())));
    }
  }
}

/**
 * Decodes ERC-20 and EIP-7708 Transfer logs. Logs with malformed data or topics are skipped.
 */
export function decodeTransferLogs(logs: readonly EoaLog[]): TransferLog[] {
  const decoded = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    strict: true,
    logs: logs.map((log) => ({
      address: log.address,
      topics: [...log.topics] as [Hex, ...Hex[]],
      data: log.data,
      blockHash: null,
      blockNumber: null,
      logIndex: null,
      transactionHash: null,
      transactionIndex: null,
      removed: false,
    })),
  });
  return decoded.map((log) => {
    const emitter = log.address.toLowerCase() as Address;
    const movement = {
      from: log.args.from.toLowerCase() as Address,
      to: log.args.to.toLowerCase() as Address,
      value: log.args.value,
    };
    // EIP-7708 uses the ERC-20 Transfer ABI for protocol-generated ETH logs.
    return emitter === '0xfffffffffffffffffffffffffffffffffffffffe'
      ? { kind: 'native', ...movement }
      : { token: emitter, ...movement };
  });
}

function buildTransactionRequest(
  account: Address,
  step: ExecutionStep,
  nonce: number,
): EoaTransactionRequest {
  const common = {
    account,
    to: step.to.toLowerCase() as Address,
    value: BigInt(step.value),
    nonce,
    ...(step.gas === undefined ? {} : { gas: BigInt(step.gas) }),
    ...(step.fees === undefined ? {} : {
      maxFeePerGas: BigInt(step.fees.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(step.fees.maxPriorityFeePerGas),
    }),
  };
  return step.kind === 'native_transfer'
    ? common
    : { ...common, data: step.data as Hex };
}

function parseRequestedNonce(value: string | undefined): number | undefined | 'out_of_range' {
  if (value === undefined) return undefined;
  const nonce = BigInt(value);
  return nonce > BigInt(Number.MAX_SAFE_INTEGER) ? 'out_of_range' : Number(nonce);
}

function failedStep(
  index: number,
  kind: ExecutionStep['kind'],
  reasonCode: EoaStepReasonCode,
): Omit<EoaStepExecution, 'durationMs'> {
  return { index, kind, status: 'rejected', reasonCode };
}

function notRunStep(index: number, kind: ExecutionStep['kind']): EoaStepExecution {
  return { index, kind, status: 'not_run', reasonCode: null, durationMs: 0 };
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new SimulatorError(
      'EXECUTION_CONFIGURATION_INVALID',
      'execution',
      `${name} must be a positive integer.`,
    );
  }
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
