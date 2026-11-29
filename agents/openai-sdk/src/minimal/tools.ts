import type { MCPServer } from "@openai/agents";
import type { ChatHost, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import { withHostMeta, withReferenceGate } from "../adapters/resolving-mcp-server.js";
import { errorFields, flowLog, toolResultFields } from "../flow-log.js";

// Existing registry names only. No new tool definitions, schemas, or handlers.
export const DEFAULT_TOOLS = [
  "read_chain", "lookup_token", "get_abi", "get_sol_code", "fiat_fetch",
  "build_txn", "build_smart_txn", "reference_calculator", "resolve", "extract",
  "propose_transaction", "swap_tokens", "continue_swap", "simulate_transaction", "simulation_result", "execution_status", "execution_transactions",
] as const;
export const PREPARE_TOOLS = new Set(["propose_transaction", "swap_tokens", "continue_swap", "simulate_transaction"]);
type Content = Awaited<ReturnType<MCPServer["callTool"]>>;
export interface Observation { tool: string; result: unknown; failed: boolean }

export function contentValue(content: Content): unknown {
  const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  try { return JSON.parse(text); } catch { return text; }
}
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
// Swap preparation returns its review ticket inside proposal or approval.
function preparationResult(name: string, value: unknown): unknown {
  const result = object(value);
  if (name === "continue_swap") {
    return { ...result, status: result.status === "ready" ? "awaiting_signature" : result.status };
  }
  if (name !== "swap_tokens") return value;
  if (result.status === "approval_required") {
    return { ...result, ...object(result.approval), status: "awaiting_signature" };
  }
  return { ...result, ...object(result.proposal ?? result.approval) };
}

const resultContent = (value: unknown): Content => [{ type: "text", text: JSON.stringify(value) }];
function mapStrings(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  return value;
}

/** Turn-local alias: the wallet is available to tools without entering model context. */
export function walletReferences(base: ReferenceGate, host: ChatHost): ReferenceGate {
  return {
    resolveArgs: (args, scope) => base.resolveArgs(
      mapStrings(args, (s) => host.walletAddress ? s.replaceAll("<ConnectedWallet>", host.walletAddress) : s) as typeof args,
      scope,
    ),
    async maskOutput(text, scope) {
      const masked = await base.maskOutput(text, scope);
      return host.walletAddress ? masked.replace(new RegExp(host.walletAddress, "gi"), "<ConnectedWallet>") : masked;
    },
  };
}

/** Canonicalize existing builders' hex wei at the transport boundary, after reference resolution. */
export function canonicalTransactionArgs(args: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!Array.isArray(args?.steps)) return args;
  return { ...args, steps: args.steps.map((step: unknown) => {
    const s = object(step);
    return typeof s.value === "string" && /^0x[0-9a-f]+$/i.test(s.value)
      ? { ...s, value: BigInt(s.value).toString(10) } : step;
  }) };
}

/** Per invocation, never shared between users. Uses the original tool names and schemas. */
export function turnTools(opts: {
  server: MCPServer; references: ReferenceGate; host: ChatHost; allowedTools: readonly string[];
  observations: Observation[]; onStart(): void; onEnd(failed: boolean): void;
}): MCPServer {
  const { server, host, observations } = opts;
  const allowed = new Set(opts.allowedTools);
  let proposalAttempted = false;
  let preparationStopped = false;
  let preparationInFlight = false;
  const raw: MCPServer = {
    name: server.name, cacheToolsList: false,
    connect: () => server.connect(), close: async () => {},
    invalidateToolsCache: () => server.invalidateToolsCache(),
    listTools: async () => (await server.listTools()).filter((t) => allowed.has(t.name)),
    async callTool(name, args, meta, options) {
      if (!allowed.has(name)) return resultContent({ error: { code: "TOOL_NOT_ALLOWED", message: "This tool is not enabled." } });
      if (PREPARE_TOOLS.has(name)) {
        if (proposalAttempted || preparationStopped || preparationInFlight) return resultContent({ error: {
          code: "PREPARATION_STOPPED", message: "A preparation was already stopped or a proposal was attempted. Check Activity before retrying.",
        } });
        // Set before awaiting so even simultaneous model calls cannot duplicate a proposal.
        if (["propose_transaction", "swap_tokens", "continue_swap"].includes(name)) proposalAttempted = true;
        preparationInFlight = true;
      }
      try {
        const content = await server.callTool(name, PREPARE_TOOLS.has(name) ? canonicalTransactionArgs(args) : args, meta, options);
        const r = object(preparationResult(name, contentValue(content)));
        if (PREPARE_TOOLS.has(name) && !["awaiting_signature", "simulation_passed"].includes(String(r.status))) preparationStopped = true;
        return content;
      } catch (error) {
        if (PREPARE_TOOLS.has(name)) preparationStopped = true;
        throw error;
      } finally {
        if (PREPARE_TOOLS.has(name)) preparationInFlight = false;
      }
    },
  };
  const scoped = withReferenceGate(withHostMeta(raw), walletReferences(opts.references, host));
  return {
    ...scoped,
    async callTool(name, args, meta, options) {
      const started = Date.now();
      // Args as the model wrote them, before host placeholder resolution (placeholders, not raw values).
      flowLog("minimal-wallet", host, "tool.start", { tool: name, args: JSON.stringify(args ?? {}) });
      opts.onStart();
      try {
        const content = await scoped.callTool(name, args, meta, options);
        const result = preparationResult(name, contentValue(content));
        const r = object(result);
        const failed = Boolean(r.error) || (PREPARE_TOOLS.has(name) && !["awaiting_signature", "simulation_passed"].includes(String(r.status)));
        observations.push({ tool: name, result, failed });
        flowLog("minimal-wallet", host, failed ? "tool.failed" : "tool.end", { tool: name, ...toolResultFields(result), ms: Date.now() - started });
        opts.onEnd(failed);
        return content;
      } catch (error) {
        flowLog("minimal-wallet", host, "tool.error", { tool: name, ...errorFields(error), ms: Date.now() - started });
        // Do not expose transport exceptions (potentially URLs/credentials) to the model or chat transcript.
        observations.push({ tool: name, failed: true, result: { error: { code: "TOOL_TRANSPORT_FAILED" } } });
        opts.onEnd(true);
        throw error;
      }
    },
  };
}
