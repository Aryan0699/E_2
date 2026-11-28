import type { ExecutionIntent, IntentHash, SimulationReport, SimulatorErrorCode } from '../simulator/index.js';
import type { TransactionRequest } from '../domain/transaction-request.js';
import type { Approval, Decision, PrePolicyDecision, WalletResult } from './orchestrator.types.js';
import type { SimulationDigest } from './simulation-digest.js';
import type { SimulationSummary } from './simulation-summary.js';

export type OrchestratorStage =
  | 'resolve'
  | 'access'
  | 'pre_policy'
  | 'simulate'
  | 'post_policy'
  | 'handoff'
  | 'approval'
  | 'execute';

export type IntegrityCheck =
  | 'request_id' // the resolver changed the request id
  | 'chain_id' // the resolver changed the chain
  | 'pre_policy_hash' // pre-policy checked a different intent than the one about to be simulated
  | 'report_hash' // the simulator reported on a different intent
  | 'approval_hash'; // the approval is bound to a different intent

/**
 * The LLM-facing result. Policy denials include fixed messages, never raw policy reasons,
 * addresses, amounts, calldata, resolved reference values or simulator internals.
 */
export type OrchestratorResult = { readonly originalOutcomes?: SimulationSummary['originalOutcomes'] } & (
  | {
    readonly status: 'access_denied';
    readonly requestId: string;
    readonly stage: 'access';
    readonly stepIndex: number;
    readonly reasonCode: string;
  }
  | {
    readonly status: 'pre_policy_denied';
    readonly requestId: string;
    readonly stage: 'pre_policy';
    /** Null when the complete prompt fails before the step loop. */
    readonly stepIndex: number | null;
    readonly reasonCode: string;
    readonly message?: string;
    readonly policyId?: number;
  }
  | {
    readonly status: 'simulation_failed';
    readonly reasonCode?: 'delegated_replay_effects_unverified';  // report the specific blocker using a stable code no effect on which transactions pass 
    readonly requestId: string;
    readonly stage: 'simulate';
    readonly stepIndex: number;
    /** Set when the simulation ran and a step failed. */
    readonly failedStep: number | null;
    /** Set when the simulator itself failed. */
    readonly errorCode: SimulatorErrorCode | null;
    readonly retryable: boolean;
  }
  | {
    readonly status: 'integrity_failed';
    readonly requestId: string;
    readonly stage: OrchestratorStage;
    readonly stepIndex: number | null;
    readonly check: IntegrityCheck;
  }
  | {
    readonly status: 'post_policy_denied';
    readonly requestId: string;
    readonly stage: 'post_policy';
    readonly stepIndex: number;
    readonly reasonCode: string;
    readonly message?: string;
    readonly policyId?: number;
    /** All post-policy denials; later steps are still simulated. */
    readonly failures: readonly { readonly stepIndex: number; readonly reasonCode: string; readonly message?: string; readonly policyId?: number }[];
  }
  | {
    /**
     * prepare() only: every check passed and the user's wallet must now approve and sign. The transactions to sign
     * are in the host-only record (`hostOnly.handoff`), never here.
     */
    readonly status: 'awaiting_signature';
    readonly requestId: string;
    readonly stage: 'handoff';
    /**
     * Identifies this handoff for the client and for status checks (the run's runId). The host stores the ticket;
     * a ticket id that was never stored refers to nothing.
     */
    readonly ticketId: string;
    /** Transactions the user will be asked to sign (one per remaining step). */
    readonly stepCount: number;
    /** Steps use the proposal's original numbering. */
    readonly simulation: SimulationDigest;
  }
  | {
    readonly status: 'approval_rejected';
    readonly requestId: string;
    readonly stage: 'approval';
    readonly reasonCode: string;
  }
  | {
    readonly status: 'execution_succeeded';
    readonly requestId: string;
    readonly stage: 'execute';
    readonly executedSteps: number;
  }
  | {
    readonly status: 'execution_failed';
    readonly requestId: string;
    readonly stage: 'execute';
    /** Failed step, or null when the wallet could not say. */
    readonly stepIndex: number | null;
    /** Steps confirmed on chain before the failure, or null when unknown. Mined steps cannot be undone. */
    readonly executedSteps: number | null;
    readonly reasonCode: string;
  }
  | {
    readonly status: 'internal_error';
    readonly requestId: string;
    readonly stage: OrchestratorStage;
    readonly stepIndex: number | null;
  });

export type OrchestratorStatus = OrchestratorResult['status'];

export interface HostStepRecord {
  readonly stepIndex: number;
  access?: Decision;
  prePolicy?: PrePolicyDecision;
  report?: SimulationReport;
  postPolicy?: Decision;
  durationMs?: number;
}

/**
 * HOST ONLY. The trusted, detailed record of a run: resolved values, reports, decisions and the raw error.
 * Never pass any of it to the model, its tools' output, or logs.
 */
export interface HostOnlyRecord {
  /** Same runId as in the trace logs. */
  readonly runId: string;
  readonly requestId: string;
  resolvedIntent?: ExecutionIntent;
  preBatchPolicy?: Decision;
  fullIntentHash?: IntentHash;
  readonly steps: HostStepRecord[];
  /** What each simulated step did on its own, plus totals. Absent when nothing was simulated. */
  simulation?: SimulationSummary;
  executableReports?: readonly SimulationReport[];
  /** prepare() only: what the user's wallet is asked to approve and sign. */
  handoff?: ExecutionHandoff;
  approval?: Approval;
  wallet?: WalletResult;
  /** The unexpected error behind an internal_error or simulation_failed result. */
  error?: unknown;
}

export interface ExecutionHandoff {
  /** Hash of the full resolved intent; the approval must name exactly this hash. */
  readonly intentHash: IntentHash;
  readonly chainId: number;
  /** The block the simulation forked from: what was checked describes the chain as of this block. */
  readonly simulatedBlock: string;
  /** The account that must sign every request; its type decides how execution is verified. */
  readonly account: ExecutionIntent['account'];
  /** One per step, in order: step N may be sent only after step N-1 is confirmed. */
  readonly transactionRequests: readonly TransactionRequest[];
}

export interface OrchestratorRun {
  /** Safe to return to the LLM. */
  readonly result: OrchestratorResult;
  /** HOST ONLY: keep out of model-visible output and logs. */
  readonly hostOnly: HostOnlyRecord;
}

const REASON_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;

/** Dependencies must return stable codes; anything else (free text, values) is replaced, never forwarded. */
export function safeReasonCode(value: unknown): string {
  return typeof value === 'string' && REASON_CODE_PATTERN.test(value) ? value : 'invalid_reason_code';
}

export function safeRequestId(value: unknown): string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value) ? value : 'invalid_request_id';
}

/** A step index or count from a dependency, accepted only if it is a small non-negative integer. */
export function safeCount(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}
