// in-memory-store.ts — StateStore for tests / Step 4. Lost on exit.

import { randomUUID } from "node:crypto";
import type {
  ChatMessage,
  Clarification,
  MessageRole,
  Plan,
  RunStatus,
  StateStore,
  StepResult,
  WaitState,
  WaitingRun,
} from "../ports/state-store.js";

interface RunRow {
  sessionId: string;
  userMessage: string;
  status: "running" | "waiting" | RunStatus;
  startedAt: number;
  plan: Plan | null;
  steps: Map<string, StepResult & { startedAt: number; finishedAt: number }>;
  finalAnswer: string | null;
  error: string | null;
  wait: (WaitState & { waitingSince: number }) | null;
  clarifications: Clarification[];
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
    this.runs.set(id, {
      sessionId, userMessage, status: "running", startedAt: Date.now(), plan: null, steps: new Map(),
      finalAnswer: null, error: null, wait: null, clarifications: [],
    });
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

  getWaitingRun(sessionId: string): WaitingRun | null {
    let found: [string, RunRow] | null = null;
    for (const entry of this.runs) {
      const r = entry[1];
      if (r.sessionId === sessionId && r.status === "waiting" && (!found || r.startedAt >= found[1].startedAt)) found = entry;
    }
    if (!found) return null;
    const [runId, r] = found;
    const wait = r.wait;
    if (!wait) return null;
    const completedSteps: Record<string, StepResult> = {};
    for (const [id, s] of r.steps) {
      if (s.status === "success") completedSteps[id] = { status: s.status, output: s.output, error: s.error };
    }
    return { ...wait, runId, sessionId, userMessage: r.userMessage, plan: r.plan, completedSteps };
  }
  claimWaitingRun(runId: string): boolean {
    const r = this.run(runId);
    if (r.status !== "waiting") return false;
    r.status = "running";
    return true;
  }
  setWaiting(runId: string, wait: WaitState): void {
    const r = this.run(runId);
    r.status = "waiting";
    r.wait = { ...wait, waitingSince: Date.now() };
    r.clarifications = wait.clarifications;
  }
  saveClarifications(runId: string, clarifications: Clarification[]): void {
    this.run(runId).clarifications = clarifications;
  }
  close(): void {}

  private run(id: string): RunRow {
    const r = this.runs.get(id);
    if (!r) throw new Error(`Unknown run ${id}`);
    return r;
  }
}
