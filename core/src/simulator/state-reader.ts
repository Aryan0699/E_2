import {
  erc20Abi,
  type Address,
  type PublicClient,
} from 'viem';

import type { ExecutionIntent } from './execution-intent.js';
import { SimulatorError } from './simulator.errors.js';

const SAFE_SYMBOL_PATTERN = /^[A-Za-z0-9.$_+\-]{1,11}$/;
const BYTECODE_PATTERN = /^0x(?:[0-9a-fA-F]{2})*$/;
const DELEGATED_CODE_PATTERN = /^0xef0100[0-9a-fA-F]{40}$/;

export type CodeKind = 'none' | 'contract' | 'delegated';

export interface Erc20TransferData {
  readonly recipient: Address;
  readonly amount: bigint;
}

export interface StateReadPlan {
  readonly account: Address;
  readonly tokens: readonly Address[];
  readonly codeAddresses: readonly Address[];
}

export interface ObservedTokenState {
  readonly token: Address;
  /** null means balanceOf could not be read at this block. */
  readonly balance: bigint | null;
  /** Untrusted or unsupported metadata is returned as null. */
  readonly symbol: string | null;
  readonly decimals: number | null;
}

export interface ObservedCode {
  readonly address: Address;
  readonly kind: CodeKind;
}

export interface ObservedAccountState {
  readonly blockNumber: bigint;
  readonly account: Address;
  readonly nativeBalance: bigint;
  readonly nonce: number;
  readonly tokens: readonly ObservedTokenState[];
  readonly code: readonly ObservedCode[];
}

export interface StateReadOptions {
  readonly blockNumber?: bigint;
  readonly stage?: 'before_state' | 'after_state';
}

export interface StateReadClient {
  getBlockNumber(): Promise<bigint>;
  getBalance(args: { readonly address: Address; readonly blockNumber: bigint }): Promise<bigint>;
  getTransactionCount(args: { readonly address: Address; readonly blockNumber: bigint }): Promise<number>;
  getCode(args: { readonly address: Address; readonly blockNumber: bigint }): Promise<string | undefined>;
  readTokenBalance(token: Address, account: Address, blockNumber: bigint): Promise<unknown>;
  readTokenSymbol(token: Address, blockNumber: bigint): Promise<unknown>;
  readTokenDecimals(token: Address, blockNumber: bigint): Promise<unknown>;
}

/** Adapts a viem public client to the narrow state-reader boundary. */
export function stateReadClientFromPublicClient(client: PublicClient): StateReadClient {
  return {
    getBlockNumber: () => client.getBlockNumber(),
    getBalance: (args) => client.getBalance(args),
    getTransactionCount: (args) => client.getTransactionCount(args),
    getCode: (args) => client.getCode(args),
    readTokenBalance: (token, account, blockNumber) => client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account],
      blockNumber,
    }),
    readTokenSymbol: (token, blockNumber) => client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'symbol',
      blockNumber,
    }),
    readTokenDecimals: (token, blockNumber) => client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'decimals',
      blockNumber,
    }),
  };
}

export class SimulatorStateReader {
  readonly #client: StateReadClient;

  constructor(client: StateReadClient) {
    this.#client = client;
  }

  async read(
    intent: ExecutionIntent,
    options: StateReadOptions = {},
  ): Promise<ObservedAccountState> {
    const plan = buildStateReadPlan(intent);
    const stage = options.stage ?? 'before_state';
    let pinnedBlock: bigint;
    try {
      pinnedBlock = options.blockNumber ?? await this.#client.getBlockNumber();
      if (pinnedBlock < 0n) throw new Error('negative block number');
    } catch (cause) {
      throw stateReadError(stage, cause);
    }

    try {
      const [nativeBalance, nonce, tokens, code] = await Promise.all([
        this.#client.getBalance({ address: plan.account, blockNumber: pinnedBlock }),
        this.#client.getTransactionCount({ address: plan.account, blockNumber: pinnedBlock }),
        Promise.all(plan.tokens.map((token) => this.#readToken(token, plan.account, pinnedBlock))),
        Promise.all(plan.codeAddresses.map(async (address) => ({
          address,
          kind: classifyCode(
            await this.#client.getCode({ address, blockNumber: pinnedBlock }),
            stage,
          ),
        }))),
      ]);

      if (nativeBalance < 0n || !Number.isSafeInteger(nonce) || nonce < 0) {
        throw new Error('RPC returned invalid account state');
      }

      return {
        blockNumber: pinnedBlock,
        account: plan.account,
        nativeBalance,
        nonce,
        tokens,
        code,
      };
    } catch (cause) {
      if (cause instanceof SimulatorError) throw cause;
      throw stateReadError(stage, cause);
    }
  }

  async #readToken(
    token: Address,
    account: Address,
    blockNumber: bigint,
  ): Promise<ObservedTokenState> {
    const [balanceResult, symbolResult, decimalsResult] = await Promise.allSettled([
      this.#client.readTokenBalance(token, account, blockNumber),
      this.#client.readTokenSymbol(token, blockNumber),
      this.#client.readTokenDecimals(token, blockNumber),
    ]);

    return {
      token,
      balance: balanceResult.status === 'fulfilled'
        ? validUint(balanceResult.value)
        : null,
      symbol: symbolResult.status === 'fulfilled'
        ? sanitizeTokenSymbol(symbolResult.value)
        : null,
      decimals: decimalsResult.status === 'fulfilled'
        ? sanitizeTokenDecimals(decimalsResult.value)
        : null,
    };
  }
}

export function buildStateReadPlan(intent: ExecutionIntent): StateReadPlan {
  const account = normalizeAddress(intent.account.address);
  const tokens: Address[] = [];
  const codeAddresses: Address[] = [];
  const tokenKeys = new Set<string>();
  const codeKeys = new Set<string>();

  const addToken = (address: string) => addUnique(tokens, tokenKeys, address);
  const addCode = (address: string) => addUnique(codeAddresses, codeKeys, address);

  addCode(account);
  for (const step of intent.steps) {
    if (step.kind === 'native_transfer') {
      addCode(step.to);
      continue;
    }
    addToken(step.to);
    addCode(step.to);
    addCode(decodeErc20TransferData(step.data).recipient);
  }

  return { account, tokens, codeAddresses };
}

export function decodeErc20TransferData(data: string): Erc20TransferData {
  if (!/^0xa9059cbb[0-9a-fA-F]{128}$/.test(data)) {
    throw new SimulatorError(
      'INVALID_INTENT',
      'validation',
      'The ERC-20 transfer calldata is invalid.',
    );
  }
  return {
    recipient: normalizeAddress(`0x${data.slice(34, 74)}`),
    amount: BigInt(`0x${data.slice(74, 138)}`),
  };
}

export function classifyCode(
  code: string | undefined,
  stage: 'before_state' | 'after_state' = 'before_state',
): CodeKind {
  if (code === undefined || code === '0x') return 'none';
  if (!BYTECODE_PATTERN.test(code)) {
    throw new SimulatorError(
      'STATE_READ_FAILED',
      stage,
      'The simulator received invalid contract code from the chain RPC.',
    );
  }
  return DELEGATED_CODE_PATTERN.test(code) ? 'delegated' : 'contract';
}

export function sanitizeTokenSymbol(value: unknown): string | null {
  return typeof value === 'string' && SAFE_SYMBOL_PATTERN.test(value) ? value : null;
}

export function sanitizeTokenDecimals(value: unknown): number | null {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 0
    && value <= 255
    ? value
    : null;
}

function validUint(value: unknown): bigint | null {
  return typeof value === 'bigint' && value >= 0n ? value : null;
}

function normalizeAddress(address: string): Address {
  return address.toLowerCase() as Address;
}

function addUnique(target: Address[], keys: Set<string>, address: string): void {
  const normalized = normalizeAddress(address);
  if (keys.has(normalized)) return;
  keys.add(normalized);
  target.push(normalized);
}

function stateReadError(
  stage: 'before_state' | 'after_state',
  cause: unknown,
): SimulatorError {
  return new SimulatorError(
    'STATE_READ_FAILED',
    stage,
    'The simulator could not read the required chain state.',
    { cause },
  );
}
