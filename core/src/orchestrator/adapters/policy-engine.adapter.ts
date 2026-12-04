import {
  evaluatePostPolicy,
  evaluatePrePolicy,
  evaluateBatchLimits,
  findBlockedRecipient,
  type AcrossWalletLimits,
  type PhoneBook,
  type PolicyCheckResult,
  type PolicyRequest,
  type PolicyTask,
  type SimulationReport as PolicySimulationReport,
  type UserConfigurables,
  checkResult,
} from '../../policy/index.js';
import type { TransactionHistoryReader } from '../../repositories/policy-usage.repository.js';
import { decodeErc20TransferData, type ExecutionIntent, type SimulationReport } from '../../simulator/index.js';
import type { Decision, HostContext, PolicyEngine } from '../orchestrator.types.js';
import { analyzeTaggedCall, type SkippedParameterCheck } from '../../policy/tagged-call.js';

/** HOST ONLY: the policy engine's full result, including its human-readable message. */
export interface PolicyDecisionRecord {
  readonly requestId: string;
  readonly stage: 'pre_policy' | 'post_policy';
  readonly stepIndex: number | null;
  readonly result: PolicyCheckResult;
}

export interface PolicyEngineAdapterOptions {
  readonly onNotEvaluated?: (record: SkippedParameterCheck & { readonly stepIndex: number }) => void;
  /** Fixed policy for CLI/tests. */
  readonly user?: UserConfigurables;
  /** Database-backed policy lookup for authenticated requests. */
  readonly getUserPolicy?: (userId: string, walletAddress: string) => UserConfigurables | null;
  /** User-wide limits must be supplied alongside database-backed wallet policies. */
  readonly getAcrossWalletLimits?: (userId: string) => AcrossWalletLimits | null;
  /** Fixed user-wide limits for CLI/tests. */
  readonly acrossWallets?: AcrossWalletLimits;
  readonly phoneBook?: PhoneBook;
  /** Dynamic phonebook lookup for authenticated requests (e.g. from database). */
  readonly getPhoneBook?: (userId: string, walletAddress: string) => PhoneBook;
  /** Required when rolling 24-hour limits are configured. */
  readonly history?: TransactionHistoryReader;
  readonly nowNs?: () => bigint;
  /**
   * Receives every raw policy result. Its reason can contain a private phone-book note, so it stays with the host.
   */
  readonly onDecision?: (record: PolicyDecisionRecord) => void;
}

/**
 * Fits the policy engine (core/src/policy) to the orchestrator's PolicyEngine interface.
 *
 * - Pre-policy for step N checks step N as a one-task batch. Every pre-policy rule is per task, so this is the same
 *   decision the batch check would make for that task.
 * - Post-policy is called once with the final candidate's cumulative report and checks the whole batch's gas.
 * - The engine's raw reason stays host-only. A fixed message associated with its code is returned to the caller.
 * - Every failure is a deny, including the engine's USER_APPROVAL findings (e.g. TRANSACTION_LIMIT_EXCEEDED): its
 *   result has no severity yet, so the orchestrator cannot tell them apart and fails closed.
 */
export function createPolicyEngineAdapter(options: PolicyEngineAdapterOptions): PolicyEngine {
  if (!options.user && !options.getUserPolicy) throw new Error('A policy source is required');
  if (options.getUserPolicy && !options.getAcrossWalletLimits) throw new Error('A user-wide policy source is required');
  // Keep one policy snapshot per resolved intent and trusted identity pair.
  const snapshots = new WeakMap<ExecutionIntent, Map<string, UserConfigurables>>();
  const logged = new WeakMap<ExecutionIntent, Set<number>>();
  const logSkipped = (intent: ExecutionIntent, indexes: readonly number[]) => {
    const seen = logged.get(intent) ?? new Set<number>();
    logged.set(intent, seen);
    for (const stepIndex of indexes) {
      if (seen.has(stepIndex)) continue;
      seen.add(stepIndex);
      const step = intent.steps[stepIndex - 1];
      if (step?.kind !== 'contract_call') continue;
      for (const record of analyzeTaggedCall(step).skipped) {
        const event = { ...record, stepIndex };
        if (options.onNotEvaluated) options.onNotEvaluated(event);
        else console.error(`[policy] not_evaluated | step=${stepIndex} check=${record.check} reason=${record.reason}${record.parameterIndex === undefined ? '' : ` parameter=${record.parameterIndex}`}`);
      }
    }
  };
  const unrestricted: UserConfigurables = {
    version: '1', supportedOperations: [], allowedChains: [], maximumTransactionAmounts: [],
    maximumPromptAmounts: [], maximumGasCosts: [], dailySpendingLimits: [], monthlySpendingLimits: [],
    autopay: { enabled: false, maximumTransactionAmount: '0' },
  };
  const userFor = (intent: ExecutionIntent, context: HostContext): UserConfigurables => {
    if (options.user) return options.user;
    const walletAddress = intent.account.address.toLowerCase();
    const key = JSON.stringify([context.userId, walletAddress]);
    const byIdentity = snapshots.get(intent);
    if (byIdentity?.has(key)) return byIdentity.get(key)!;
    const policy = options.getUserPolicy!(context.userId, walletAddress) ?? unrestricted;
    if (byIdentity) byIdentity.set(key, policy);
    else snapshots.set(intent, new Map([[key, policy]]));
    return policy;
  };
  const decide = (
    stage: PolicyDecisionRecord['stage'],
    stepIndex: number | null,
    requestId: string,
    result: PolicyCheckResult,
  ): Decision => {
    options.onDecision?.({ requestId, stage, stepIndex, result });
    if (result.success === true) return { allowed: true };
    const reasonCode = policyReasonCode(result.reason);
    return { allowed: false, reasonCode, message: policyReasonMessage(reasonCode), policyId: result.policyId ?? 0 };
  };

  const phoneBookFor = (intent: ExecutionIntent, context: HostContext): PhoneBook =>
    options.getPhoneBook?.(context.userId, intent.account.address.toLowerCase()) ??
    options.phoneBook ?? { version: '1', blocked: [] };

  return {
    async evaluatePreflight(resolvedIntent, context: HostContext) {
      const request = toPolicyRequest(resolvedIntent, context, resolvedIntent.steps.map((_, offset) => offset + 1));
      const blocked = findBlockedRecipient(request, phoneBookFor(resolvedIntent, context));
      return blocked
        ? { ...decide('pre_policy', blocked.stepIndex, resolvedIntent.requestId, checkResult([blocked.reason])), stepIndex: blocked.stepIndex }
        : { allowed: true };
    },
    async evaluatePreBatch(resolvedIntent, context: HostContext) {
      logSkipped(resolvedIntent, resolvedIntent.steps.map((_, i) => i + 1));
      const user = userFor(resolvedIntent, context);
      const request = toPolicyRequest(resolvedIntent, context, resolvedIntent.steps.map((_, offset) => offset + 1));
      const acrossWallets = options.acrossWallets ?? options.getAcrossWalletLimits?.(context.userId) ?? null;
      return decide('pre_policy', null, resolvedIntent.requestId, evaluateBatchLimits(request, user, options.history, options.nowNs?.(), acrossWallets));
    },
    async evaluatePreSimulation({ stepIndex, resolvedIntent }, context: HostContext) {
      logSkipped(resolvedIntent, [stepIndex]);
      const user = userFor(resolvedIntent, context);
      const request = toPolicyRequest(resolvedIntent, context, [stepIndex]);
      const phoneBook = phoneBookFor(resolvedIntent, context);
      return decide('pre_policy', stepIndex, resolvedIntent.requestId, evaluatePrePolicy(request, user, phoneBook));
    },
    async evaluatePostSimulation({ stepIndex, resolvedIntent, cumulativeIntent, report }, context: HostContext) {
      const user = userFor(resolvedIntent, context);
      const request = toPolicyRequest(cumulativeIntent, context, cumulativeIntent.steps.map((_, offset) => offset + 1));
      return decide('post_policy', stepIndex, cumulativeIntent.requestId, evaluatePostPolicy(request, toPolicyReport(report), user));
    },
  };
}

/** Builds the engine's request from the given 1-based steps of an intent. */
export function toPolicyRequest(
  intent: ExecutionIntent,
  context: HostContext,
  stepIndexes: readonly number[],
): PolicyRequest {
  return {
    requestId: intent.requestId,
    userId: context.userId,
    walletAddress: intent.account.address.toLowerCase(),
    tasks: stepIndexes.map((stepIndex) => toPolicyTask(intent, stepIndex)),
  };
}

export function toPolicyTask(intent: ExecutionIntent, stepIndex: number): PolicyTask {
  const step = intent.steps[stepIndex - 1];
  if (!step) throw new Error('step index out of range');
  const common = {
    taskId: `step-${stepIndex}`,
    kind: step.kind,
    chainId: intent.chainId,
    account: intent.account,
  };
  if (step.kind === 'contract_call') {
    const tagged = analyzeTaggedCall(step);
    return { ...common, recipient: step.to, asset: { kind: 'native' }, amount: step.value,
      ...(tagged.recipients.length ? { additionalRecipients: tagged.recipients } : {}),
      ...(tagged.spending.length ? { additionalSpending: tagged.spending } : {}),
      ...(tagged.approvals?.length ? { approvals: tagged.approvals } : {}),
    };
  }
  if (step.kind === 'native_transfer' || step.kind === 'contract_deploy' || step.kind === 'contract_setup') {
    return { ...common, recipient: step.to, asset: { kind: 'native' }, amount: step.value };
  }
  if (step.kind === 'erc20_transfer') {
    const transfer = decodeErc20TransferData(step.data);
    return {
      ...common,
      recipient: transfer.recipient,
      asset: { kind: 'erc20', token: step.to },
      amount: transfer.amount.toString(),
    };
  }
  throw new Error('Unsupported transaction kind');
}

/**
 * The policy engine keeps its own copy of the report type, where `entryPointDeposit` is required-but-nullable while
 * the simulator may omit it. Same data, normalized.
 */
function toPolicyReport(report: SimulationReport): PolicySimulationReport {
  return {
    ...report,
    accountState: { ...report.accountState, entryPointDeposit: report.accountState.entryPointDeposit ?? null },
  };
}

const POLICY_CODE = /^(?:\[[^\]]*\]\s*)?([A-Z][A-Z0-9_]{0,62}):/;

/** "[step-1] RECIPIENT_BLOCKED: <message>" → "recipient_blocked". Anything else → "policy_denied". */
export function policyReasonCode(reason: unknown): string {
  const match = typeof reason === 'string' ? POLICY_CODE.exec(reason) : null;
  return match?.[1] ? match[1].toLowerCase() : 'policy_denied';
}

/** Safe messages for policy results. Never forward text from a raw policy reason. */
const POLICY_MESSAGES: Readonly<Record<string, string>> = {
  empty_batch: 'At least one task is required.',
  duplicate_task_id: 'Every task must have a unique task ID.',
  unsupported_operation: 'This operation is not enabled.',
  unsupported_chain: 'This chain is not enabled.',
  unsupported_account_type: 'The account type is not supported.',
  invalid_account_address: 'The selected account must be a valid address.',
  invalid_recipient: 'The recipient must be a valid address.',
  recipient_blocked: 'The recipient is blocked by your policy settings.',
  transaction_limit_exceeded: 'The transaction amount exceeds your configured per-transaction limit.',
  autopay_disabled: 'Autopay is disabled in your policy settings.',
  eoa_autopay_unsupported: 'Autopay requires a scoped smart-account permission.',
  autopay_limit_exceeded: 'The payment exceeds your configured autopay transaction limit.',
  prompt_amount_limit_exceeded: 'Total amount in this prompt exceeds your configured limit.',
  daily_usage_unavailable: 'Transaction history is unavailable.',
  daily_spending_limit_exceeded: 'Transactions in the past 24 hours plus this prompt exceed your configured limit.',
  monthly_usage_unavailable: 'Transaction history is unavailable.',
  monthly_spending_limit_exceeded: 'Transactions in the past 30 days plus this prompt exceed your configured limit.',
  daily_across_wallets_usage_unavailable: 'Transaction history across your wallets is unavailable.',
  daily_across_wallets_limit_exceeded: 'Transactions across your wallets in the past 24 hours plus this prompt exceed your configured limit.',
  monthly_across_wallets_usage_unavailable: 'Transaction history across your wallets is unavailable.',
  monthly_across_wallets_limit_exceeded: 'Transactions across your wallets in the past 30 days plus this prompt exceed your configured limit.',
  batch_limit_unavailable: 'Batch limits could not be evaluated safely.',
  gas_limit_exceeded: 'The simulated maximum gas cost exceeds your configured limit.',
  invalid_gas_report: 'The simulation contains an invalid gas value.',
  invalid_daily_spending_data: 'Daily spending could not be evaluated safely.',
};

export function policyReasonMessage(reasonCode: string): string {
  return POLICY_MESSAGES[reasonCode] ?? 'A policy check prevented this request.';
}
