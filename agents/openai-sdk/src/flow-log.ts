import { debugBlock, focusedConsoleEnabled } from '../../../core/src/logger/debug-console.js';

// Compact operational logs; focused diagnostics use deliberate summaries below.
export interface FlowScope { turnId?: string; chatSessionId?: string }
type Fields = Record<string, string | number | boolean | undefined>;
const LOG_FIELDS = new Set(['model', 'api', 'tool', 'tools', 'status', 'code', 'error', 'http', 'invalid_tool',
  'history', 'clarifications', 'maxTurns', 'chars', 'toolCalls', 'requests', 'inTokens', 'outTokens',
  'reviewTokens', 'totalTokens', 'ms', 'run', 'questions', 'limit', 'stages']);
const token = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-zA-Z0-9_.:/-]{1,100}$/.test(value) ? value : undefined;

export function flowLog(runtime: string, scope: FlowScope | undefined, event: string, fields: Fields = {}): void {
  if (focusedConsoleEnabled()) return;
  const context = scope?.turnId ? ` turn=${scope.turnId.slice(0, 8)}` : scope?.chatSessionId ? ` chat=${scope.chatSessionId.slice(0, 8)}` : "";
  const details = Object.entries(fields).filter(([key, value]) => LOG_FIELDS.has(key) && value !== undefined)
    .map(([key, value]) => `${key}=${String(value).replace(/[\r\n\t]/g, " ").slice(0, 300)}`).join(" ");
  console.error(`[${new Date().toISOString().slice(11, 23)}] [${runtime}${context}] ${event}${details ? ` | ${details}` : ""}`);
}

export interface AgentDebugScope extends FlowScope { taskId?: string; subtaskId?: string; invocationId?: string }
export function agentDebugInput(agent: 'planner' | 'executor', scope: AgentDebugScope, input: {
  request: string; history: readonly { role: string; content: string }[];
  clarifications: readonly { question: string; answer: string }[];
  workflow?: { organizedRequest: string; constraints: readonly string[];
    activeSubtask: { id: string; task: string }; completed: readonly { id: string; status: string }[];
    remaining: readonly { id: string; task: string }[] };
}): void {
  if (!focusedConsoleEnabled()) return;
  debugBlock(agent, 'input', scope, {
    requestChars: input.request.length, historyTurns: input.history.length,
    clarificationCount: input.clarifications.length,
    subtaskCount: input.workflow?.activeSubtask ? 1 : 0,
    completedStages: input.workflow?.completed.length ?? 0,
    remainingStages: input.workflow?.remaining.length ?? 0,
  });
}

export function agentDebugOutput(agent: 'planner' | 'executor', scope: AgentDebugScope, output: string): void {
  if (!focusedConsoleEnabled()) return;
  try {
    const data = JSON.parse(output.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')) as Record<string, unknown>;
    const kind = agent === 'planner' ? data.mode : data.kind;
    debugBlock(agent, 'output', scope, {
      structured: true,
      kind: typeof kind === 'string' && ['plan', 'answer', 'question', 'failure', 'success', 'prepare', 'execute'].includes(kind) ? kind : 'unknown',
      subtaskCount: Array.isArray(data.subtasks) ? data.subtasks.length : 0,
    });
  } catch { debugBlock(agent, 'output', scope, { structured: false }); }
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
