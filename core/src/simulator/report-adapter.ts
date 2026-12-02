import type { Address } from 'viem';

import type { EoaExecutionResult, EoaStepExecution } from './eoa/eoa-executor.js';
import { hashExecutionIntent, type ExecutionIntent, type IntentHash } from '../domain/execution-intent.js';
import {
  parseSimulationReport,
  type SimulationReport,
  type TokenBalance,
} from '../domain/simulation-report.js';
import { SimulatorError } from './simulator.errors.js';
import { createdAddresses, decodeErc20TransferData } from './request-adapter.js';
import {
  type ObservedAccountState,
  type ObservedTokenState,
} from './state-cache.js';

/**
 * Notice codes: facts worth showing, never a verdict. Consumers should not depend on the exact list; it may grow.
 */
export const SIMULATION_NOTICES = [
  'contract_effects_not_fully_checked', // arbitrary calls may change allowances, NFTs or unobserved state
  'state_not_restored', // the fork could not be verified as restored
  'token_balance_unavailable', // a token balance could not be read before or after
  'balance_changes_unexplained', // the account's ETH or token balances moved differently from what the steps say
  'eth_change_unexplained', // ETH changed by more or less than the ETH sent plus gas
  'token_not_contract', // a step's token address has no code: the transfer "succeeds" but nothing moves
  'unexpected_token', // a token no step names changed the account's balance (found through Transfer events)
  'unexpected_token_change', // a named token's balance changed differently from what the steps send
  'events_disagree_with_balance', // Transfer events claim a different change than the real balance
  'recipient_receives_less', // events show the recipient got less than sent (e.g. fee-on-transfer); events only
  'recipient_is_self', // a step sends to the account itself: costs gas, balance of that asset unchanged
  'recipient_is_contract', // the recipient has code that runs when it receives
  'recipient_is_delegated', // the recipient is an EIP-7702 delegated wallet: code runs when it receives
  'duplicate_symbol', // different token contracts in this plan report the same symbol (a fake can copy a name)
  'symbol_hidden', // a token's symbol was not a plain short name (e.g. instruction text) and was dropped
  'contract_created', // a step deployed a contract
  'created_token', // the account holds a token that this intent created (e.g. an initial supply)
  'intent_check_failed', // the deployed contract does not match what the user asked for
] as const;

export type SimulationNotice = (typeof SIMULATION_NOTICES)[number];

export interface EoaSimulationReportInput {
  readonly simulationId: string;
  readonly sessionId?: string;
  readonly intent: ExecutionIntent;
  readonly intentHash?: IntentHash;
  readonly baseFeePerGas: bigint;
  readonly before: ObservedAccountState;
  readonly after: ObservedAccountState;
  readonly execution: EoaExecutionResult;
  /** Earlier failures that were rolled back before this report's after-state. */
  readonly rolledBackSteps?: ReadonlySet<number>;
  readonly stateRestored: boolean;
  readonly durationMs: number;
  /** Results of the deployed-contract probes, when the intent deployed something. */
  readonly intentChecks?: readonly { readonly id: string; readonly passed: boolean }[];
}

export function buildEoaSimulationReport(input: EoaSimulationReportInput): SimulationReport {
  try {
    validateInputShape(input);    // we need a recipient fact (native ,delegate) attached to each step ---> no extra rpc call 
    const codeKinds = (state: ObservedAccountState) => new Map(
      state.code.map((entry) => [normalizeAddress(entry.address), entry.kind] as const),
    );
    const beforeCode = codeKinds(input.before);   
    const afterCode = codeKinds(input.after);
    const account = normalizeAddress(input.intent.account.address);
    const steps = input.execution.steps.map((step, offset) => {
      const request = input.intent.steps[offset]!;
      const recipient = normalizeAddress(request.to);
      return {
        ...buildStep(step),
        ...(step.status === 'success' && step.transfers?.length && !input.rolledBackSteps?.has(step.index) ? {
          transfers: step.transfers.map((event) => ({ ...event, value: event.value.toString() })),
        } : {}),
        ...(request.kind === 'native_transfer' ? {
          plainNativeRecipient: recipient !== account && beforeCode.get(recipient) === 'none' && afterCode.get(recipient) === 'none',
          ...(recipient !== account && beforeCode.get(recipient) === 'delegated' && afterCode.get(recipient) === 'delegated'
            ? { delegatedNativeRecipient: true } : {}),
        } : {}),
      };
    });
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
    const nativeExplained = nativeChange === expectedNativeChange(input);
    const factNotices = buildFactNotices(input, tokenResult.balances, nativeExplained);
    const balancesExplained = !factNotices.has('contract_effects_not_fully_checked')
      && tokenResult.complete
      && nativeExplained
      && !factNotices.has('unexpected_token')
      && !factNotices.has('unexpected_token_change');
    const failedStep = input.execution.steps.find(
      (step) => step.status === 'reverted' || step.status === 'rejected',
    );

    const intentFailed = input.intentChecks?.some((check) => !check.passed) === true;
    if (intentFailed) factNotices.add('intent_check_failed');
    const notices: SimulationNotice[] = [];
    if (!input.stateRestored) notices.push('state_not_restored');
    if (!tokenResult.complete) notices.push('token_balance_unavailable');
    if (!balancesExplained) notices.push('balance_changes_unexplained');
    for (const notice of SIMULATION_NOTICES) {
      if (factNotices.has(notice) && !notices.includes(notice)) notices.push(notice);
    }

    return parseSimulationReport({
      version: '1',
      simulationId: input.simulationId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      requestId: input.intent.requestId,
      intentHash: input.intentHash ?? hashExecutionIntent(input.intent),
      chain: {
        chainId: input.intent.chainId,
        blockNumber: input.before.blockNumber.toString(),
        baseFeePerGas: input.baseFeePerGas.toString(),
      },
      account: input.intent.account,
      outcome: {
        allSucceeded: failedStep === undefined && !intentFailed,
        failedStep: failedStep?.index ?? (intentFailed ? steps.length : null),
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
      ...(input.intentChecks ? { intentChecks: input.intentChecks.map((c) => ({ id: c.id, passed: c.passed })) } : {}),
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
    if (input.rolledBackSteps?.has(result.index)) continue;
    if (result.gasUsed !== undefined && result.effectiveGasPrice !== undefined) {
      expected -= result.gasUsed * result.effectiveGasPrice;
    }
    const step = input.intent.steps[offset];
    if (
      result.status === 'success'
      && step !== undefined
      && step.kind !== 'erc20_transfer'
      && normalizeAddress(step.to) !== account
    ) {
      // ETH sent: to a recipient, or into a contract being deployed/set up.
      expected -= BigInt(step.value);
    }
  }
  return expected;
}

/**
 * Compares what the steps say, what the balances say, and what the Transfer events say. Balances are the truth;
 * events can lie and are only used to find tokens and to show recipient-side effects.
 */
function buildFactNotices(
  input: EoaSimulationReportInput,
  balances: readonly TokenBalance[],
  nativeExplained: boolean,
): Set<SimulationNotice> {
  const notices = new Set<SimulationNotice>();
  if (input.intent.steps.some((step) => step.kind === 'contract_call')) {
    notices.add('contract_effects_not_fully_checked');
  }
  const account = normalizeAddress(input.intent.account.address);
  const codeKinds = new Map(
    input.before.code.map((entry) => [normalizeAddress(entry.address), entry.kind]),
  );
  const steps = input.intent.steps.map((step, offset) => ({
    step,
    result: input.execution.steps[offset],
    recipient: normalizeAddress(
      step.kind === 'erc20_transfer' ? decodeErc20TransferData(step.data).recipient : step.to,
    ),
  }));
  const succeeded = steps.filter(({ result }) => result?.status === 'success' && !input.rolledBackSteps?.has(result.index));
  // Contracts this intent deploys: their tokens (e.g. a premint to the account) are expected.
  const created = new Set<string>(createdAddresses(input.intent));
  if (succeeded.some(({ step }) => step.kind === 'contract_deploy')) notices.add('contract_created');

  for (const { step, recipient } of steps) {
    // Deploys call the factory and setup calls target a just-created contract: no recipient.
    if (step.kind === 'contract_deploy' || step.kind === 'contract_setup') continue;
    if (recipient === account) notices.add('recipient_is_self');
    else if (codeKinds.get(recipient) === 'delegated') notices.add('recipient_is_delegated');
    else if (codeKinds.get(recipient) === 'contract') notices.add('recipient_is_contract');
  }

  const tokensBySymbol = new Map<string, Set<string>>();
  for (const balance of balances) {
    if (balance.symbol === null) continue;
    const tokens = tokensBySymbol.get(balance.symbol) ?? new Set<string>();
    tokens.add(normalizeAddress(balance.token));
    tokensBySymbol.set(balance.symbol, tokens);
  }
  if ([...tokensBySymbol.values()].some((tokens) => tokens.size > 1)) notices.add('duplicate_symbol');
  if ([...input.before.tokens, ...input.after.tokens].some((token) => token.symbolHidden)) {
    notices.add('symbol_hidden');
  }

  const namedTokens = new Set(
    steps.filter(({ step }) => step.kind === 'erc20_transfer').map(({ step }) => normalizeAddress(step.to)),
  );
  for (const token of namedTokens) {
    if (codeKinds.get(token) === 'none') notices.add('token_not_contract');
  }

  const events = succeeded.flatMap(({ result }) => result?.transfers ?? []).filter((event) => 'token' in event);
  for (const balance of balances) {
    const token = normalizeAddress(balance.token);
    const change = BigInt(balance.change);
    if (created.has(token)) {
      notices.add('created_token');
    } else if (!namedTokens.has(token)) {
      notices.add('unexpected_token');
    } else {
      let expected = 0n;
      for (const { step, recipient } of succeeded) {
        if (step.kind !== 'erc20_transfer' || normalizeAddress(step.to) !== token || recipient === account) continue;
        expected -= decodeErc20TransferData(step.data).amount;
      }
      if (change !== expected) notices.add('unexpected_token_change');
    }

    let eventsNet = 0n;
    for (const event of events) {
      if (normalizeAddress(event.token) !== token) continue;
      if (normalizeAddress(event.to) === account) eventsNet += event.value;
      if (normalizeAddress(event.from) === account) eventsNet -= event.value;
    }
    if (eventsNet !== change) notices.add('events_disagree_with_balance');
  }

  for (const { step, result, recipient } of succeeded) {
    if (step.kind !== 'erc20_transfer') continue;
    const token = normalizeAddress(step.to);
    const stepEvents = (result?.transfers ?? []).filter((event) => 'token' in event && normalizeAddress(event.token) === token);
    if (stepEvents.length === 0) continue;
    const received = stepEvents
      .filter((event) => normalizeAddress(event.to) === recipient)
      .reduce((total, event) => total + event.value, 0n);
    if (received < decodeErc20TransferData(step.data).amount) notices.add('recipient_receives_less');
  }

  if (!nativeExplained) notices.add('eth_change_unexplained');
  return notices;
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
