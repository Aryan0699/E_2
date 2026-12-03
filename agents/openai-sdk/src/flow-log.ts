import { debugBlock, focusedConsoleEnabled } from '../../../core/src/logger/debug-console.js';

// Compact operational logs; focused diagnostics use deliberate summaries below.
export interface FlowScope { turnId?: string; chatSessionId?: string }
type Fields = Record<string, string | number | boolean | undefined>;
const token = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-zA-Z0-9_.:/-]{1,100}$/.test(value) ? value : undefined;

export function flowLog(runtime: string, scope: FlowScope | undefined, event: string, fields: Fields = {}): void {
  if (focusedConsoleEnabled()) return;
  const context = scope?.turnId ? ` turn=${scope.turnId.slice(0, 8)}` : scope?.chatSessionId ? ` chat=${scope.chatSessionId.slice(0, 8)}` : "";
  const details = Object.entries(fields).filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${String(value).replace(/[\r\n\t]/g, " ").slice(0, 300)}`).join(" ");
  console.error(`[${new Date().toISOString().slice(11, 23)}] [${runtime}${context}] ${event}${details ? ` | ${details}` : ""}`);
}

const readable = (value: string, max = 1400) => value.length > max ? `${value.slice(0, max)}… [shortened]` : value;
export interface AgentDebugScope extends FlowScope { taskId?: string; subtaskId?: string; invocationId?: string }
export function agentDebugInput(agent: 'planner' | 'executor', scope: AgentDebugScope, input: {
  request: string; history: readonly { role: string; content: string }[];
  clarifications: readonly { question: string; answer: string }[];
  workflow?: { organizedRequest: string; constraints: readonly string[];
    activeSubtask: { id: string; task: string }; completed: readonly { id: string; status: string }[];
    remaining: readonly { id: string; task: string }[] };
}): void {
  if (!focusedConsoleEnabled()) return;
  const lines = [`Request: ${readable(input.request)}`];
  if (input.workflow) lines.push(`Active task: ${input.workflow.activeSubtask.id} — ${readable(input.workflow.activeSubtask.task)}`,
    `Organized request: ${readable(input.workflow.organizedRequest)}`,
    `Constraints: ${input.workflow.constraints.map((s) => readable(s, 250)).join('; ') || 'none'}`,
    `Completed: ${input.workflow.completed.map((s) => `${s.id} (${s.status})`).join(', ') || 'none'}`,
    `Remaining: ${input.workflow.remaining.map((s) => `${s.id}: ${readable(s.task, 200)}`).join('; ') || 'none'}`);
  for (const answer of input.clarifications) lines.push(`Clarification: ${readable(answer.question, 350)}\nAnswer: ${readable(answer.answer, 700)}`);
  for (const message of input.history.slice(-2)) lines.push(`Recent ${message.role}: ${readable(message.content, 450)}`);
  debugBlock(agent, 'input', scope, lines);
}

export function agentDebugOutput(agent: 'planner' | 'executor', scope: AgentDebugScope, output: string): void {
  if (!focusedConsoleEnabled()) return;
  try {
    const data = JSON.parse(output.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')) as Record<string, unknown>;
    const lines: string[] = [];
    if (agent === 'planner') {
      lines.push(`Mode: ${String(data.mode)}`, `Organized request: ${readable(String(data.organizedRequest ?? ''))}`);
      if (Array.isArray(data.constraints)) lines.push(`Constraints: ${data.constraints.map((s) => readable(String(s), 250)).join('; ') || 'none'}`);
      if (Array.isArray(data.subtasks)) for (const task of data.subtasks) {
        if (task && typeof task === 'object') lines.push(`${task.id}: ${readable(String(task.task), 600)}\nDepends on: ${Array.isArray(task.dependsOn) ? task.dependsOn.join(', ') || 'none' : 'none'}`);
      }
    } else lines.push(`Reply kind: ${String(data.kind ?? 'unknown')}`, `Reply: ${readable(String(data.text ?? ''))}`,
      ...(data.workflowOutcome ? [`Workflow outcome: ${String(data.workflowOutcome)}`] : []));
    debugBlock(agent, 'output', scope, lines);
  } catch { debugBlock(agent, 'output', scope, [`Unstructured reply: ${readable(output)}`]); }
}

export function errorFields(error: unknown): Fields {
  const e = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const nested = e.error && typeof e.error === "object" ? e.error as Record<string, unknown> : {};
  const message = typeof e.message === "string" ? e.message : "";
  return {
    error: token(e.name) ?? "Error",
    http: typeof e.status === "number" ? e.status : undefined,
    code: token(e.code) ?? token(nested.code),
    invalid_tool: token(/attempted to call tool ['"]([^'"]+)['"]/i.exec(message)?.[1]),
  };
}

export function toolResultFields(value: unknown): Fields {
  try {
    const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
    if (Array.isArray(parsed)) {
      const block = parsed.find((item) => item?.type === "text" && typeof item.text === "string");
      return block ? toolResultFields(block.text) : {};
    }
    if (!parsed || typeof parsed !== "object") return {};
    const r = parsed as Record<string, unknown>;
    if (Array.isArray(r.content)) return toolResultFields(r.content);
    const error = r.error && typeof r.error === "object" ? r.error as Record<string, unknown> : {};
    return { status: token(r.status), code: token(error.code) ?? token(r.code) ?? token(r.reasonCode) ?? token(r.errorCode) };
  } catch { return {}; }
}
