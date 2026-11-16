import {
  evaluatePostPolicy,
  evaluatePrePolicy,
  evaluateBatchLimits,
  type PhoneBook,
  type PolicyCheckResult,
  type PolicyRequest,
  type PolicyTask,
  type SimulationReport as PolicySimulationReport,
  type UserConfigurables,
} from '../../policy/index.js';
import type { TransactionHistoryReader } from '../../repositories/policy-usage.repository.js';
import { decodeErc20TransferData, type ExecutionIntent, type SimulationReport } from '../../simulator/index.js';
import type { Decision, HostContext, PolicyEngine } from '../orchestrator.types.js';

/** HOST ONLY: the policy engine's full result, including its human-readable message. */
export interface PolicyDecisionRecord {
  readonly requestId: string;
  readonly stage: 'pre_policy' | 'post_policy';
  readonly stepIndex: number | null;
  readonly result: PolicyCheckResult;
}

export interface PolicyEngineAdapterOptions {
  readonly user: UserConfigurables;
  readonly phoneBook: PhoneBook;
  /** Required when rolling 24-hour limits are configured. */
  readonly history?: TransactionHistoryReader;
  readonly nowNs?: () => bigint;
  /**
   * Receives every policy result with its full message. The message can hold private data (for example the note
   * stored with a blocked address), so it must stay with the host: never pass it to the model or to logs.
   */
  readonly onDecision?: (record: PolicyDecisionRecord) => void;
}

/**
 * Fits the policy engine (core/src/policy) to the orchestrator's PolicyEngine interface.
 *
 * - Pre-policy for step N checks step N as a one-task batch. Every pre-policy rule is per task, so this is the same
 *   decision the batch check would make for that task.
 * - Post-policy for step N checks the report for steps 1..N, so the last step checks the whole batch.
 * - The engine's `reason` ("CODE: message") is reduced to the lower_snake_case code. The message goes only to
 *   `onDecision`.
 * - Every failure is a deny, including the engine's USER_APPROVAL findings (e.g. TRANSACTION_LIMIT_EXCEEDED): its
 *   result has no severity yet, so the orchestrator cannot tell them apart and fails closed.
 */
export function createPolicyEngineAdapter(options: PolicyEngineAdapterOptions): PolicyEngine {
  const decide = (
    stage: PolicyDecisionRecord['stage'],
    stepIndex: number | null,
    requestId: string,
    result: PolicyCheckResult,
  ): Decision => {
    options.onDecision?.({ requestId, stage, stepIndex, result });
    return result.success === true ? { allowed: true } : { allowed: false, reasonCode: policyReasonCode(result.reason) };
  };

  return {
    async evaluatePreBatch(resolvedIntent, context: HostContext) {
      const request = toPolicyRequest(resolvedIntent, context, resolvedIntent.steps.map((_, offset) => offset + 1));
      return decide('pre_policy', null, resolvedIntent.requestId, evaluateBatchLimits(request, options.user, options.history, options.nowNs?.()));
    },
    async evaluatePreSimulation({ stepIndex, resolvedIntent }, context: HostContext) {
      const request = toPolicyRequest(resolvedIntent, context, [stepIndex]);
      return decide('pre_policy', stepIndex, resolvedIntent.requestId, evaluatePrePolicy(request, options.user, options.phoneBook));
    },
    async evaluatePostSimulation({ stepIndex, cumulativeIntent, report }, context: HostContext) {
      const request = toPolicyRequest(cumulativeIntent, context, cumulativeIntent.steps.map((_, offset) => offset + 1));
      return decide('post_policy', stepIndex, cumulativeIntent.requestId, evaluatePostPolicy(request, toPolicyReport(report), options.user));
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
  if (step.kind === 'native_transfer') {
    return { ...common, recipient: step.to, asset: { kind: 'native' }, amount: step.value };
  }
  const transfer = decodeErc20TransferData(step.data);
  return {
    ...common,
    recipient: transfer.recipient,
    asset: { kind: 'erc20', token: step.to },
    amount: transfer.amount.toString(),
  };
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
