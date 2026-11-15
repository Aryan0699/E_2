import type { Address } from 'viem';

import type { EoaExecutionResult, EoaStepExecution } from './eoa/eoa-executor.js';
import type { ExecutionIntent } from '../domain/execution-intent.js';
import { hashExecutionIntent } from '../domain/execution-intent.js';
import {
  parseSimulationReport,
  type SimulationReport,
  type TokenBalance,
} from '../domain/simulation-report.js';
import { SimulatorError } from './simulator.errors.js';
import { decodeErc20TransferData } from './request-adapter.js';
import {
  type ObservedAccountState,
  type ObservedTokenState,
} from './state-cache.js';

export interface EoaSimulationReportInput {
  readonly simulationId: string;
  readonly intent: ExecutionIntent;
  readonly baseFeePerGas: bigint;
  readonly before: ObservedAccountState;
  readonly after: ObservedAccountState;
  readonly execution: EoaExecutionResult;
  readonly stateRestored: boolean;
  readonly durationMs: number;
}

export function buildEoaSimulationReport(input: EoaSimulationReportInput): SimulationReport {
  try {
    validateInputShape(input);
    const steps = input.execution.steps.map((step) => buildStep(step));
    const estimatedGas = steps.reduce(
      (total, step) => total + BigInt(step.estimatedGasCost),
      0n,
    );
    const maximumGas = steps.reduce(
      (total, step) => total + BigInt(step.maxGasCost),
      0n,
    );

    const tokenResult = buildTokenBalances(input.before.tokens, input.after.tokens);
    const nativeChange = input.after.nativeBalance - input.before.nativeBalance;
    const balancesExplained = tokenResult.complete
      && nativeChange === expectedNativeChange(input)
      && tokenChangesExplained(input, tokenResult.balances);
    const failedStep = input.execution.steps.find(
      (step) => step.status === 'reverted' || step.status === 'rejected',
    );

    const notices: string[] = [];
    if (!tokenResult.complete) notices.push('token_balance_unavailable');
    if (!balancesExplained) notices.push('balance_changes_unexplained');
    if (!input.stateRestored) notices.push('state_not_restored');

    return parseSimulationReport({
      version: '1',
      simulationId: input.simulationId,
      requestId: input.intent.requestId,
      intentHash: hashExecutionIntent(input.intent),
      chain: {
        chainId: input.intent.chainId,
        blockNumber: input.before.blockNumber.toString(),
        baseFeePerGas: input.baseFeePerGas.toString(),
      },
      account: input.intent.account,
      outcome: {
        allSucceeded: failedStep === undefined,
        failedStep: failedStep?.index ?? null,
      },
      steps,
      gas: {
        estimated: estimatedGas.toString(),
        maximum: maximumGas.toString(),
      },
      accountState: {
        native: balance(input.before.nativeBalance, input.after.nativeBalance),
        tokens: tokenResult.balances,
      },
      notices,
      checks: {
        stateRestored: input.stateRestored,
        balanceChangesExplained: balancesExplained,
      },
      durationMs: input.durationMs,
    });
  } catch (cause) {
    if (cause instanceof SimulatorError && cause.code === 'REPORT_INVALID') throw cause;
    throw new SimulatorError(
      'REPORT_INVALID',
      'report',
      'The simulator could not produce a valid factual report.',
      { cause },
    );
  }
}

function buildStep(step: EoaStepExecution) {
  const mined = step.status === 'success' || step.status === 'reverted';
  if (mined && (
    step.gasUsed === undefined
    || step.effectiveGasPrice === undefined
    || step.gasLimit === undefined
    || step.maxFeePerGas === undefined
  )) {
    reportInvalid('A mined step is missing required gas facts.');
  }

  const estimatedGasCost = mined
    ? step.gasUsed! * step.effectiveGasPrice!
    : 0n;
  const maxGasCost = mined
    ? step.gasLimit! * step.maxFeePerGas!
    : 0n;
  if (maxGasCost < estimatedGasCost) {
    reportInvalid('A step maximum gas cost is lower than its simulated gas cost.');
  }

  return {
    index: step.index,
    kind: step.kind,
    status: step.status,
    reasonCode: step.reasonCode,
    gasUsed: (step.gasUsed ?? 0n).toString(),
    estimatedGasCost: estimatedGasCost.toString(),
    maxGasCost: maxGasCost.toString(),
  };
}

function validateInputShape(input: EoaSimulationReportInput): void {
  const account = normalizeAddress(input.intent.account.address);
  if (
    normalizeAddress(input.before.account) !== account
    || normalizeAddress(input.after.account) !== account
  ) {
    reportInvalid('The observed state does not belong to the execution account.');
  }
  if (input.before.blockNumber > input.after.blockNumber) {
    reportInvalid('The after-state block precedes the before-state block.');
  }
  if (input.baseFeePerGas < 0n) reportInvalid('The base fee cannot be negative.');
  if (!Number.isSafeInteger(input.durationMs) || input.durationMs < 0) {
    reportInvalid('The simulation duration is invalid.');
  }
  if (input.execution.steps.length !== input.intent.steps.length) {
    reportInvalid('The execution result does not contain every intent step.');
  }
  input.execution.steps.forEach((step, offset) => {
    if (step.index !== offset + 1 || step.kind !== input.intent.steps[offset]?.kind) {
      reportInvalid('The execution steps do not match the intent order.');
    }
  });
}

function expectedNativeChange(input: EoaSimulationReportInput): bigint {
  const account = normalizeAddress(input.intent.account.address);
  let expected = 0n;
  for (const [offset, result] of input.execution.steps.entries()) {
    if (result.gasUsed !== undefined && result.effectiveGasPrice !== undefined) {
      expected -= result.gasUsed * result.effectiveGasPrice;
    }
    const step = input.intent.steps[offset];
    if (
      result.status === 'success'
      && step?.kind === 'native_transfer'
      && normalizeAddress(step.to) !== account
    ) {
      expected -= BigInt(step.value);
    }
  }
  return expected;
}

function tokenChangesExplained(
  input: EoaSimulationReportInput,
  balances: readonly TokenBalance[],
): boolean {
  const account = normalizeAddress(input.intent.account.address);
  const expected = new Map<string, bigint>();
  for (const [offset, result] of input.execution.steps.entries()) {
    const step = input.intent.steps[offset];
    if (result.status !== 'success' || step?.kind !== 'erc20_transfer') continue;
    const token = normalizeAddress(step.to);
    const transfer = decodeErc20TransferData(step.data);
    if (normalizeAddress(transfer.recipient) === account) continue;
    expected.set(token, (expected.get(token) ?? 0n) - transfer.amount);
  }

  for (const tokenBalance of balances) {
    const token = normalizeAddress(tokenBalance.token);
    if (BigInt(tokenBalance.change) !== (expected.get(token) ?? 0n)) return false;
    expected.delete(token);
  }
  return [...expected.values()].every((change) => change === 0n);
}

function buildTokenBalances(
  before: readonly ObservedTokenState[],
  after: readonly ObservedTokenState[],
): { readonly balances: TokenBalance[]; readonly complete: boolean } {
  const beforeMap = uniqueTokenMap(before);
  const afterMap = uniqueTokenMap(after);
  const orderedTokens = [...beforeMap.keys()];
  for (const token of afterMap.keys()) {
    if (!beforeMap.has(token)) orderedTokens.push(token);
  }

  const balances: TokenBalance[] = [];
  let complete = true;
  for (const token of orderedTokens) {
    const beforeToken = beforeMap.get(token);
    const afterToken = afterMap.get(token);
    if (
      beforeToken?.balance === null
      || beforeToken?.balance === undefined
      || afterToken?.balance === null
      || afterToken?.balance === undefined
    ) {
      complete = false;
      continue;
    }
    balances.push({
      token: token as Address,
      symbol: stableMetadata(beforeToken.symbol, afterToken.symbol),
      decimals: stableMetadata(beforeToken.decimals, afterToken.decimals),
      before: beforeToken.balance.toString(),
      after: afterToken.balance.toString(),
      change: (afterToken.balance - beforeToken.balance).toString(),
    });
  }
  return { balances, complete };
}

function uniqueTokenMap(tokens: readonly ObservedTokenState[]): Map<string, ObservedTokenState> {
  const map = new Map<string, ObservedTokenState>();
  for (const token of tokens) {
    const key = normalizeAddress(token.token);
    if (map.has(key)) reportInvalid('The observed state contains a duplicate token.');
    map.set(key, token);
  }
  return map;
}

function stableMetadata<T>(before: T | null, after: T | null): T | null {
  if (before !== null && after !== null && before !== after) return null;
  return after ?? before;
}

function balance(before: bigint, after: bigint) {
  if (before < 0n || after < 0n) reportInvalid('A balance cannot be negative.');
  return {
    before: before.toString(),
    after: after.toString(),
    change: (after - before).toString(),
  };
}

function normalizeAddress(address: string): string {
  return address.toLowerCase();
}

function reportInvalid(message: string): never {
  throw new SimulatorError('REPORT_INVALID', 'report', message);
}
