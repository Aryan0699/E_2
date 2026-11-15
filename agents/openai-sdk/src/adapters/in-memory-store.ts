// in-memory-store.ts — StateStore for tests / Step 4. Lost on exit.

import { randomUUID } from "node:crypto";
import type { ChatMessage, MessageRole, Plan, RunStatus, StateStore, StepResult } from "../ports/state-store.js";

interface RunRow {
  sessionId: string;
  userMessage: string;
  status: "running" | RunStatus;
  plan: Plan | null;
  steps: Map<string, StepResult & { startedAt: number; finishedAt: number }>;
  finalAnswer: string | null;
  error: string | null;
}

export class InMemoryStateStore implements StateStore {
  private readonly messages = new Map<string, ChatMessage[]>();
  readonly runs = new Map<string, RunRow>();

  ensureSession(sessionId: string): void {
    if (!this.messages.has(sessionId)) this.messages.set(sessionId, []);
  }
  appendMessage(sessionId: string, role: MessageRole, content: string): void {
    this.ensureSession(sessionId);
    this.messages.get(sessionId)!.push({ role, content, createdAt: Date.now() });
  }
  loadRecentMessages(sessionId: string, limit: number): ChatMessage[] {
    return limit <= 0 ? [] : (this.messages.get(sessionId) ?? []).slice(-limit);
  }
  createRun(sessionId: string, userMessage: string): string {
    const id = randomUUID();
    this.runs.set(id, { sessionId, userMessage, status: "running", plan: null, steps: new Map(), finalAnswer: null, error: null });
    return id;
  }
  savePlan(runId: string, plan: Plan): void {
    this.run(runId).plan = plan;
  }
  saveStepResult(runId: string, stepId: string, result: StepResult, startedAt: number, finishedAt: number): void {
    this.run(runId).steps.set(stepId, { ...result, startedAt, finishedAt });
  }
  finishRun(runId: string, status: RunStatus, finalAnswer: string | null, error: string | null): void {
    Object.assign(this.run(runId), { status, finalAnswer, error });
  }
  close(): void {}

  private run(id: string): RunRow {
    const r = this.runs.get(id);
    if (!r) throw new Error(`Unknown run ${id}`);
    return r;
  }
}
