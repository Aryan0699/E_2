// Human-readable server logs. Never pass prompts, tool arguments, raw provider errors, or responses here.
export interface FlowScope { turnId?: string; chatSessionId?: string }
type Fields = Record<string, string | number | boolean | undefined>;
const token = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-zA-Z0-9_.:/-]{1,100}$/.test(value) ? value : undefined;

export function flowLog(runtime: string, scope: FlowScope | undefined, event: string, fields: Fields = {}): void {
  const context = scope?.turnId ? ` turn=${scope.turnId.slice(0, 8)}` : scope?.chatSessionId ? ` chat=${scope.chatSessionId.slice(0, 8)}` : "";
  const details = Object.entries(fields).filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${String(value).replace(/[\r\n\t]/g, " ").slice(0, 300)}`).join(" ");
  console.error(`[${new Date().toISOString().slice(11, 23)}] [${runtime}${context}] ${event}${details ? ` | ${details}` : ""}`);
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
