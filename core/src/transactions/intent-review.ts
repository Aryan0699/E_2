import type { ExecutionStep } from '../domain/execution-intent.js';
import type { OrchestratorRunRecord } from '../repositories/orchestrator-runs/index.js';

export class ReviewWorkflowError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'ReviewWorkflowError'; }
}

export interface QueuedItem {
  readonly itemId: string;
  readonly position: number;
  readonly tool: string;
  /** Arguments as supplied to the builder, before reference resolution. */
  readonly input: Record<string, unknown>;
  readonly transaction: ExecutionStep;
  /** Private deterministic builder evidence; the reviewer receives only output quote quantities and token/slippage facts. */
  readonly quote?: Record<string, unknown>;
}

export interface ReferenceOrigin {
  readonly ref: string;
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly inputRefs: readonly string[];
  /** Verified public unit evidence for exact conversion; amount values remain in the vault. */
  readonly output?: { readonly unit: 'base_units'; readonly asset: {
    readonly kind: 'native' | 'erc20'; readonly chainId: number; readonly decimals: number;
    readonly decimalsSource: 'native' | 'local_registry' | 'onchain';
    readonly address?: string; readonly symbol?: string; readonly blockNumber?: string;
  } };
}

export interface AttemptSnapshot {
  readonly request: string;
  readonly workflow?: WorkflowContext;
  readonly clarifications: readonly { question: string; answer: string }[];
  readonly items: readonly QueuedItem[];
  readonly origins: readonly ReferenceOrigin[];
  /** Recent sanitized chat turns: context for references such as "the same as before", never authorization. */
  readonly recentConversation?: readonly { role: string; content: string }[];
}

export interface IntentReview {
  readonly decision: 'approve' | 'rebuild_required' | 'cannot_proceed' | 'needs_builder' | 'stop';
  readonly mode: 'send' | 'dry_run' | 'unclear';
  /** Concise findings referring to positions and placeholders, never contract-supplied instructions. */
  readonly findings: readonly string[];
  readonly warnings?: readonly string[];
  /** Host-recorded comparison evidence, with references preserved and values kept private. */
  readonly comparisonErrors?: readonly { expression: string; code: string }[];
  readonly comparisons?: readonly { expression: string; satisfied: boolean }[];
}

export interface ReviewedExecution {
  readonly status: 'awaiting_signature';
  readonly ticketId: string;
  readonly droppedSteps: readonly { stepIndex: number; reasonCode: string }[];
}

/** Trusted host port. IDs are private state, never tool arguments or choices made by the model. */
export interface TransactionWorkflow {
  begin(snapshot: AttemptSnapshot): string;
  simulated(attemptId: string, simulationId: string): OrchestratorRunRecord;
  reviewed(attemptId: string, decision: IntentReview): void;
  execute(attemptId: string): ReviewedExecution;
  abandon(attemptId: string): void;
  recordOrigins(origins: readonly ReferenceOrigin[]): void;
  origins(references: readonly string[]): ReferenceOrigin[];
}

export function referencesIn(value: unknown): string[] {
  return [...new Set(JSON.stringify(value)?.match(/<(?:Placeholder(?:_[A-Za-z_]+|ContactName|Name)|Resolved)[1-9]\d*>/g) ?? [])];
}

/** A confirmed amount received by the execution wallet, saved as a placeholder with a recorded origin. */
export interface VerifiedProceedRef {
  readonly amountRef: string;
  readonly unit: 'base_units';
  readonly token: string;
  readonly symbol?: string;
  readonly decimals: number;
  readonly chainId: number;
}

/** Sanitized context shared by builder and fresh reviewer. Planner output remains guidance. */
export interface WorkflowContext {
  readonly rootId: string;
  readonly organizedRequest: string;
  readonly constraints: readonly string[];
  readonly activeSubtask: { readonly id: string; readonly task: string; readonly dependsOn: readonly string[] };
  readonly completed: readonly { readonly id: string; readonly task: string; readonly status: string;
    /** The builder model's own account of the stage. Unverified prose: never evidence that something happened. */
    readonly builderReport: string;
    /** Host-verified per-transaction statuses from the execution ticket. */
    readonly transactions?: readonly { readonly stepIndex: number; readonly status: string; readonly reasonCode: string | null }[];
    /** Host-verified token amounts received by the execution wallet in this stage's confirmed transactions (placeholders, base units). */
    readonly verifiedProceeds?: readonly VerifiedProceedRef[] }[];
  readonly remaining: readonly { readonly id: string; readonly task: string }[];
  readonly referenceOrigins: readonly ReferenceOrigin[];
  readonly prepareOnly: boolean;
}
