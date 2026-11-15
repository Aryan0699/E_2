// orchestrator.ts
// load history → plan → execute steps in order → final answer, persisting as it goes.
// Never imports SQLite, core DB helpers or MCP classes: only the ports.

import type { Plan, PlanStep, StateStore, StepResult } from "./ports/state-store.js";
import type { Planner } from "./agent/planner.js";
import type { Executor } from "./agent/executor.js";
import type { Answerer } from "./agent/answerer.js";

export type OrchestratorEvent =
  | { type: "planning" }
  | { type: "plan"; plan: Plan }
  | { type: "step_start"; step: PlanStep; index: number; total: number }
  | { type: "step_end"; step: PlanStep; result: StepResult; ms: number }
  | { type: "answering" };

export interface TurnResult {
  runId: string;
  status: "completed" | "failed";
  answer: string;
  plan: Plan | null;
}

export class Orchestrator {
  constructor(
    private readonly deps: {
      store: StateStore;
      planner: Planner;
      executor: Executor;
      answerer: Answerer;
      historyLimit: number;
      onEvent?: (e: OrchestratorEvent) => void;
    }
  ) {}

  async handle(sessionId: string, request: string): Promise<TurnResult> {
    const { store, planner, executor, answerer, historyLimit } = this.deps;
    const emit = (e: OrchestratorEvent) => this.deps.onEvent?.(e);

    // History is loaded BEFORE the new message is written, so it isn't duplicated.
    store.ensureSession(sessionId);
    const history = store.loadRecentMessages(sessionId, historyLimit);
    store.appendMessage(sessionId, "user", request);
    const runId = store.createRun(sessionId, request);

    const finish = (status: "completed" | "failed", answer: string, plan: Plan | null, error: string | null): TurnResult => {
      store.finishRun(runId, status, answer, error);
      store.appendMessage(sessionId, "assistant", answer, runId);
      return { runId, status, answer, plan };
    };

    // 1. Plan
    emit({ type: "planning" });
    let plan: Plan;
    try {
      plan = await planner.plan(request, history);
    } catch (e) {
      const msg = errMsg(e);
      return finish("failed", `Sorry, I couldn't plan that request (${msg}).`, null, `planner: ${msg}`);
    }
    store.savePlan(runId, plan);
    emit({ type: "plan", plan });

    if (plan.direct_answer !== null) return finish("completed", plan.direct_answer, plan, null);

    // 2. Execute in order; each step sees only the results of its depends_on steps.
    const results = new Map<string, StepResult>();
    for (const [i, step] of plan.steps.entries()) {
      emit({ type: "step_start", step, index: i, total: plan.steps.length });
      const context = step.depends_on.length
        ? step.depends_on.map((d) => `[${d}] ${plan.steps.find((s) => s.id === d)?.task}\n→ ${results.get(d)?.output}`).join("\n\n")
        : null;

      const startedAt = Date.now();
      const result = await executor.execute(step.task, context); // LLM + MCP first...
      const finishedAt = Date.now();
      store.saveStepResult(runId, step.id, result, startedAt, finishedAt); // ...then write, per step
      results.set(step.id, result);
      emit({ type: "step_end", step, result, ms: finishedAt - startedAt });

      if (result.status !== "success") {
        // Stop on the first failure.
        const answer = `I couldn't complete step ${step.id} ("${step.task}"): ${result.error ?? "unknown error"}`;
        return finish("failed", answer, plan, `step ${step.id}: ${result.error}`);
      }
    }

    // 3. Final answer
    emit({ type: "answering" });
    const summary = plan.steps.map((s) => `[${s.id}] ${s.task}\n→ ${results.get(s.id)?.output}`).join("\n\n");
    try {
      const answer = await answerer.answer(request, summary);
      return finish("completed", answer || summary, plan, null);
    } catch (e) {
      // Steps succeeded; fall back to the raw results rather than losing them.
      return finish("completed", summary, plan, `answerer: ${errMsg(e)}`);
    }
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
