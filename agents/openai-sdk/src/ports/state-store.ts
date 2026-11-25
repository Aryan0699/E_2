// state-store.ts
// The source of truth for memory. Synchronous on purpose (matches the core DB
// helpers): run LLM/MCP calls first, then write. Never hold a write open across an await.

export type MessageRole = "user" | "assistant";

export interface ChatMessage {
  role: MessageRole;
  content: string;
  createdAt: number; // epoch ms
}

export interface PlanStep {
  id: string;
  task: string;
  depends_on: string[];
  expected_output: string;
  /** Number of wallet transactions in the batch, or null for a lookup. Older plans may omit it. */
  transaction_step_count?: number | null;
}

/** How the user's reply to a pending question was judged (by the Planner or Executor). */
export type ReplyVerdict = "answered" | "unclear" | "unrelated";

export interface Plan {
  goal: string;
  direct_answer: string | null;
  /** Set when the Planner needs information from the user before it can plan. */
  clarifying_question: string | null;
  /** Set only when the input contained a pending question and the user's reply. */
  reply_verdict: ReplyVerdict | null;
  steps: PlanStep[];
}

export type StepStatus = "success" | "failed";

export interface StepResult {
  status: StepStatus;
  output: string | null;
  error: string | null;
}

export type RunStatus = "completed" | "failed" | "cancelled" | "expired";

export type PendingKind = "planner_question" | "executor_question";

/** A question the user has answered. Kept on the run so later calls can use it. */
export interface Clarification {
  kind: PendingKind;
  stepId: string | null;
  question: string;
  answer: string;
}

/** Everything needed to pause a run, and to resume it later (even after a restart). */
export interface WaitState {
  kind: PendingKind;
  stepId: string | null; // the step that asked (executor_question only)
  question: string; // the original question, reused word for word in re-asks
  questionsAsked: number;
  reaskCount: number;
  clarifications: Clarification[];
}

export interface WaitingRun extends WaitState {
  runId: string;
  sessionId: string;
  userMessage: string;
  plan: Plan | null;
  waitingSince: number; // epoch ms
  /** Results of steps that already finished successfully, keyed by step id. */
  completedSteps: Record<string, StepResult>;
}

/** How the run's prompt got past the input firewall (set when the host ran one). */
export interface RunMeta {
  firewallVerdict: "ALLOW" | "SUSPICIOUS";
  firewallTraceId: string;
}

export interface StateStore {
  ensureSession(sessionId: string): void;
  /** Only user prompts, final answers, and the agent's questions. Never raw tool output. */
  appendMessage(sessionId: string, role: MessageRole, content: string, runId?: string): void;
  /** Last `limit` messages, oldest first. */
  loadRecentMessages(sessionId: string, limit: number): ChatMessage[];

  createRun(sessionId: string, userMessage: string, meta?: RunMeta): string; // returns runId
  savePlan(runId: string, plan: Plan): void;
  saveStepResult(runId: string, stepId: string, result: StepResult, startedAt: number, finishedAt: number): void;
  finishRun(runId: string, status: RunStatus, finalAnswer: string | null, error: string | null): void;

  // --- clarification ---
  /** The session's run that is paused waiting for the user, if any (most recent). */
  getWaitingRun(sessionId: string): WaitingRun | null;
  /** Atomically move a run from 'waiting' to 'running'. False if it was not waiting (e.g. already claimed). */
  claimWaitingRun(runId: string): boolean;
  /** Pause a running run: status 'waiting', store the question and counters, restart the wait clock. */
  setWaiting(runId: string, wait: WaitState): void;
  /** Persist the answered questions of a run that is continuing. */
  saveClarifications(runId: string, clarifications: Clarification[]): void;

  close(): void;
}
