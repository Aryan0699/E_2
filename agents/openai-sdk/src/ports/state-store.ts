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
}

export interface Plan {
  goal: string;
  direct_answer: string | null;
  steps: PlanStep[];
}

export type StepStatus = "success" | "failed";

export interface StepResult {
  status: StepStatus;
  output: string | null;
  error: string | null;
}

export type RunStatus = "completed" | "failed";

export interface StateStore {
  ensureSession(sessionId: string): void;
  /** Only user prompts and final assistant answers. Never raw tool output. */
  appendMessage(sessionId: string, role: MessageRole, content: string, runId?: string): void;
  /** Last `limit` messages, oldest first. */
  loadRecentMessages(sessionId: string, limit: number): ChatMessage[];

  createRun(sessionId: string, userMessage: string): string; // returns runId
  savePlan(runId: string, plan: Plan): void;
  saveStepResult(runId: string, stepId: string, result: StepResult, startedAt: number, finishedAt: number): void;
  finishRun(runId: string, status: RunStatus, finalAnswer: string | null, error: string | null): void;

  close(): void;
}
