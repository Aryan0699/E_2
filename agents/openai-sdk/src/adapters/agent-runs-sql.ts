// agent-runs-sql.ts
// SQL + row mapping for the clarification columns of agent_runs (core migration 6).
// Shared by LocalSqliteStore and CoreDbStateStore so the two can't drift apart.
// Pure: no DB handle here; each store runs these with its own connection/helpers.

import type { Clarification, Plan, StepResult, WaitState, WaitingRun } from "../ports/state-store.js";

export const SELECT_WAITING_RUN = `
  SELECT id, session_id, user_message, plan_json, pending_kind, pending_step_id, pending_question,
         waiting_since, questions_asked, reask_count, clarifications_json
  FROM agent_runs
  WHERE session_id = ? AND status = 'waiting'
  ORDER BY started_at DESC
  LIMIT 1`;

export const SELECT_COMPLETED_STEPS = `
  SELECT step_id, status, output, error FROM agent_steps WHERE run_id = ? AND status = 'success'`;

/** Run with the run id; exactly 1 changed row means this caller won the claim. */
export const CLAIM_WAITING_RUN = `UPDATE agent_runs SET status = 'running' WHERE id = ? AND status = 'waiting'`;

export const SET_WAITING = `
  UPDATE agent_runs
  SET status = 'waiting', pending_kind = @kind, pending_step_id = @stepId, pending_question = @question,
      waiting_since = @now, questions_asked = @questionsAsked, reask_count = @reaskCount,
      clarifications_json = @clarifications
  WHERE id = @runId AND status = 'running'`;

export const SAVE_CLARIFICATIONS = `UPDATE agent_runs SET clarifications_json = ? WHERE id = ?`;

export interface WaitingRunRow {
  id: string;
  session_id: string;
  user_message: string;
  plan_json: string | null;
  pending_kind: WaitState["kind"];
  pending_step_id: string | null;
  pending_question: string;
  waiting_since: number;
  questions_asked: number;
  reask_count: number;
  clarifications_json: string;
}

export interface StepRow {
  step_id: string;
  status: "success";
  output: string | null;
  error: string | null;
}

// Stored as snake_case JSON, matching the column comment in the migration.
interface StoredClarification {
  kind: Clarification["kind"];
  step_id: string | null;
  question: string;
  answer: string;
}

export function encodeClarifications(list: Clarification[]): string {
  return JSON.stringify(
    list.map((c): StoredClarification => ({ kind: c.kind, step_id: c.stepId, question: c.question, answer: c.answer }))
  );
}

function decodeClarifications(json: string): Clarification[] {
  return (JSON.parse(json) as StoredClarification[]).map((c) => ({
    kind: c.kind,
    stepId: c.step_id,
    question: c.question,
    answer: c.answer,
  }));
}

/** Plans saved before migration 6 lack the new fields; default them. */
export function decodePlan(json: string | null): Plan | null {
  if (!json) return null;
  const p = JSON.parse(json) as Partial<Plan> & Pick<Plan, "goal" | "steps">;
  return {
    goal: p.goal,
    direct_answer: p.direct_answer ?? null,
    clarifying_question: p.clarifying_question ?? null,
    reply_verdict: p.reply_verdict ?? null,
    steps: p.steps,
  };
}

export function setWaitingParams(runId: string, wait: WaitState) {
  return {
    runId,
    kind: wait.kind,
    stepId: wait.stepId,
    question: wait.question,
    now: Date.now(),
    questionsAsked: wait.questionsAsked,
    reaskCount: wait.reaskCount,
    clarifications: encodeClarifications(wait.clarifications),
  };
}

export function toWaitingRun(row: WaitingRunRow, steps: StepRow[]): WaitingRun {
  const completedSteps: Record<string, StepResult> = {};
  for (const s of steps) completedSteps[s.step_id] = { status: s.status, output: s.output, error: s.error };
  return {
    runId: row.id,
    sessionId: row.session_id,
    userMessage: row.user_message,
    plan: decodePlan(row.plan_json),
    kind: row.pending_kind,
    stepId: row.pending_step_id,
    question: row.pending_question,
    waitingSince: row.waiting_since,
    questionsAsked: row.questions_asked,
    reaskCount: row.reask_count,
    clarifications: decodeClarifications(row.clarifications_json),
    completedSteps,
  };
}
