import type { Logger } from '../logger/logger.js';
import type { ExecutionIntent, IntentHash, SimulationReport } from '../simulator/index.js';

/**
 * Narrow dependency interfaces for the orchestrator. Each owner replaces the fake with a real implementation that
 * fits the same shape. Policy denials may carry fixed user-facing messages alongside stable reason codes.
 */

/** Trusted context from the host (MCP server session). Never taken from model arguments. */
export interface HostContext {
  readonly executionMode?: 'wallet' | 'autopay';
  readonly autopaySessionRef?: string;
  readonly userId: string;
  readonly walletId: string;
  readonly sessionId: string;
  readonly source: string;
  /** Trusted chat turn when the orchestrator was called by the agent. */
  readonly turnId?: string;
}

/**
 * What the Builder hands over: an execution intent whose fields may still hold references (e.g. `<Resolved1>`)
 * instead of real values. Only the resolver reads it; the orchestrator reads `requestId` and `chainId`.
 */
export interface UnresolvedExecutionIntent {
  readonly requestId: string;
  readonly chainId?: number;
  readonly [field: string]: unknown;
}

export type Decision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reasonCode: string; readonly message?: string; readonly policyId?: number };

/** Pre-policy may bind its decision to the intent it checked (steps 1..N). */
export type PrePolicyDecision =
  | { readonly allowed: true; readonly intentHash?: IntentHash }
  | { readonly allowed: false; readonly reasonCode: string; readonly message?: string; readonly policyId?: number };

export interface StepInput {
  /** 1-based. */
  readonly stepIndex: number;
  readonly resolvedIntent: ExecutionIntent;
}

export interface PostPolicyInput extends StepInput {
  /** Full final candidate. stepIndex is its last step, whose cumulative report covers the entire batch. */
  readonly cumulativeIntent: ExecutionIntent;
  /** Passed through untouched, including reason codes and notices. */
  readonly report: SimulationReport;
}

export interface Resolver {
  materializeExecutionIntent(intent: UnresolvedExecutionIntent, context: HostContext): Promise<ExecutionIntent>;
}

export interface AccessLayer {
  checkStep(input: StepInput, context: HostContext): Promise<Decision>;
}

export interface PolicyEngine {
  /** Hard stop for blocked recipients across the original resolved request, before simulation or selective recovery. */
  evaluatePreflight?(intent: ExecutionIntent, context: HostContext): Promise<Decision & { readonly stepIndex?: number }>;
  /** Aggregate limits over the supplied candidate; prepare() supplies the final surviving subset. */
  evaluatePreBatch?(intent: ExecutionIntent, context: HostContext): Promise<Decision>;
  evaluatePreSimulation(input: StepInput, context: HostContext): Promise<PrePolicyDecision>;
  /** Batch-level post-policy, called once after every candidate step has simulated successfully. */
  evaluatePostSimulation(input: PostPolicyInput, context: HostContext): Promise<Decision>;
}

/** One request's private simulation fork (the simulator's SimulationSession fits this shape). */
export interface SimulationSessionPort {
  readonly stepCount: number;
  readonly sessionId?: string | undefined;
  /** Local fork facts for tracing only (the simulator's sessions provide them). */
  readonly fork?: { readonly pid: number | undefined; readonly port: number };
  /** Report for steps 1..stepIndex; steps are run once each, in order. */
  runStep(stepIndex: number, rollbackFailure?: boolean, retain?: (report: SimulationReport) => boolean): Promise<SimulationReport>;
  /** Restores the fork to `prefixLength` committed steps and rebinds the session to `nextIntent`. */
  rewindTo?(prefixLength: number, nextIntent: ExecutionIntent): Promise<SimulationReport | void>;
  /** Destroys the fork. Idempotent. */
  close(): Promise<void>;
}

/** The simulator's SessionSimulator fits this shape. */
export interface SessionSimulatorPort {
  openSession(intent: ExecutionIntent): Promise<SimulationSessionPort>;
}

export interface ApprovalRequest {
  readonly resolvedIntent: ExecutionIntent;
  /** Hash of the full resolved intent. The user approves exactly this. */
  readonly intentHash: IntentHash;
  /** One report per step: reports[N-1] covers steps 1..N. */
  readonly reports: readonly SimulationReport[];
}

export type Approval =
  | { readonly approved: true; readonly intentHash: IntentHash; readonly approvalId: string }
  | { readonly approved: false; readonly reasonCode: string };

export type GrantedApproval = Extract<Approval, { readonly approved: true }>;

export interface ApprovalManager {
  requestApproval(request: ApprovalRequest, context: HostContext): Promise<Approval>;
}

/**
 * An EOA sends one transaction per step, in order, stopping at the first failure. Steps already mined cannot be
 * undone, so a failure reports how many landed.
 */
export type WalletResult =
  | { readonly ok: true; readonly executedSteps: number }
  | {
    readonly ok: false;
    /** 1-based step that failed. */
    readonly failedStep: number;
    /** Steps confirmed on chain before the failure. */
    readonly executedSteps: number;
    readonly reasonCode: string;
  };

export interface WalletExecutionAdapter {
  execute(resolvedIntent: ExecutionIntent, approval: GrantedApproval, context: HostContext): Promise<WalletResult>;
}

export interface OrchestratorDependencies {
  readonly resolver: Resolver;
  readonly accessLayer: AccessLayer;
  readonly policyEngine: PolicyEngine;
  readonly simulator: SessionSimulatorPort;
  readonly approvalManager: ApprovalManager;
  readonly walletExecutionAdapter: WalletExecutionAdapter;
  /**
   * Trace output. Defaults to the shared logger (core/src/logger, `getLogger()`); `null` disables logging. Receives
   * only ids, step indexes, stages, decisions, codes, durations and the local fork's pid/port.
   */
  readonly logger?: Logger | null;
  /**
   * Also log each run's host-only record (resolved addresses, amounts, reports, decisions) as one `run output (raw)`
   * line. Defaults to ORCHESTRATOR_LOG_RAW (false; refused in production). The LLM-facing result is always logged.
   */
  readonly logRawOutput?: boolean;
  /** Milliseconds; used for durations only. */
  readonly now?: () => number;
  /** Id of one run (defaults to a random UUID); separates retries of the same requestId in the trace. */
  readonly newRunId?: () => string;
}
