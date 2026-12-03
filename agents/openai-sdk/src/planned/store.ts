import { execute, query, queryOne, transaction } from '../../../../core/src/db/index.js';
import type { ChatHost } from '../../../../core/src/chat/agent-runtime.js';
import type { AgentInputItem } from '@openai/agents';
import type { ChatMessage, Clarification } from '../ports/state-store.js';
import type { Subtask, WorkflowPlan } from './planner.js';
import type { VerifiedProceedRef } from '../../../../core/src/transactions/intent-review.js';

export interface Stage extends Subtask {
  status: 'pending' | 'working' | 'awaiting_user' | 'awaiting_execution' | 'completed' | 'partial' | 'blocked' | 'failed';
  summary: string;
  taskId: string;
  ticketId?: string;
  simulationId?: string;
  /** Logical subtasks executed together in this stage (independent subtasks share one ticket). */
  subtaskIds?: string[];
  /** Host-verified statuses only. */
  transactions?: { stepIndex: number; status: string; reasonCode: string | null }[];
  /** Host-verified amounts received in this stage's confirmed transactions (placeholders, base units). */
  verifiedProceeds?: VerifiedProceedRef[];
  conversation?: AgentInputItem[];
}
export interface WorkflowState {
  version: 1;
  id: string;
  host: ChatHost;
  originalRequest: string;
  plan: WorkflowPlan;
  stages: Stage[];
  index: number;
  status: 'running' | 'awaiting_user' | 'awaiting_execution' | 'completed' | 'partial' | 'cancelled' | 'failed';
  clarifications: Clarification[];
  initialHistory: ChatMessage[];
  question?: string;
  questionsAsked: number;
  waitingSince?: number;
  revisions: number;
  updatedAt: number;
  /** Model tokens spent by planner, builders and reviewers in this workflow. */
  tokensUsed?: number;
  /** First model-suggested title, returned when the workflow finishes. */
  title?: string;
}
export interface WorkflowStore {
  load(id: string): WorkflowState | null;
  latest(sessionId: string, userId: string): WorkflowState | null;
  unfinished(): WorkflowState[];
  save(state: WorkflowState): void;
  /** Single-process SQLite host; the database CAS also prevents duplicate dispatch on repeated events. */
  claim(id: string): boolean;
  release(id: string): void;
  resetLeases(): void;
}
interface Row { workflow_json: string; run_status?: string }
const decode = (row: Row | undefined): WorkflowState | null => {
  if (!row) return null;
  const state = JSON.parse(row.workflow_json) as WorkflowState;
  if (row.run_status && ['cancelled','failed','expired'].includes(row.run_status) && ['running','awaiting_user','awaiting_execution'].includes(state.status)) state.status = row.run_status === 'failed' ? 'failed' : 'cancelled';
  return state;
};
export class DbWorkflowStore implements WorkflowStore {
  readonly held = new Set<string>();
  load(id: string) { return decode(queryOne<Row>('SELECT workflow_json, status AS run_status FROM agent_runs WHERE id = ? AND workflow_json IS NOT NULL', [id])); }
  latest(sessionId: string, userId: string) {
    return decode(queryOne<Row>(`SELECT r.workflow_json, r.status AS run_status FROM agent_runs r JOIN agent_sessions s ON s.id = r.session_id
      WHERE r.session_id = ? AND s.user_id = ? AND r.workflow_json IS NOT NULL ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`, [sessionId, userId]));
  }
  unfinished() { return query<Row>("SELECT workflow_json, status AS run_status FROM agent_runs WHERE status IN ('running','waiting') AND workflow_json IS NOT NULL AND json_extract(workflow_json, '$.status') IN ('running','awaiting_user','awaiting_execution')").map((r) => decode(r)!); }
  save(state: WorkflowState) {
    state.updatedAt = Math.max(Date.now(), state.updatedAt + 1);
    transaction(() => {
      execute('UPDATE agent_runs SET workflow_json = ? WHERE id = ?', [JSON.stringify({ ...state, leased: this.held.has(state.id) ? 1 : 0 }), state.id]);
      execute("UPDATE agent_steps SET status = 'skipped' WHERE run_id = ? AND step_id NOT IN (SELECT value FROM json_each(?)) AND status = 'pending'", [state.id, JSON.stringify(state.stages.map((s) => s.id))]);
      for (const [index, stage] of state.stages.entries()) {
        execute(`INSERT INTO agent_steps (run_id, step_id, position, task, depends_on_json, expected_output, status, output, runtime_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id,step_id) DO UPDATE SET
          position=excluded.position, task=excluded.task, depends_on_json=excluded.depends_on_json,
          expected_output=excluded.expected_output, status=excluded.status, output=excluded.output, runtime_json=excluded.runtime_json`,
        [state.id, stage.id, index, stage.task, JSON.stringify(stage.dependsOn), stage.completionCriteria, ['completed','partial'].includes(stage.status) ? 'success' : ['failed','blocked'].includes(stage.status) ? 'failed' : ['cancelled','failed','completed','partial'].includes(state.status) ? 'skipped' : 'pending', stage.summary || null, JSON.stringify(stage)]);
      }
    });
  }
  claim(id: string) { const claimed = execute("UPDATE agent_runs SET workflow_json = json_set(workflow_json, '$.leased', 1) WHERE id = ? AND COALESCE(json_extract(workflow_json, '$.leased'),0) = 0", [id]).changes === 1; if (claimed) this.held.add(id); return claimed; }
  release(id: string) { this.held.delete(id); execute("UPDATE agent_runs SET workflow_json = json_remove(workflow_json, '$.leased') WHERE id = ?", [id]); }
  resetLeases() { execute("UPDATE agent_runs SET workflow_json = json_remove(workflow_json, '$.leased') WHERE workflow_json IS NOT NULL"); }
}
