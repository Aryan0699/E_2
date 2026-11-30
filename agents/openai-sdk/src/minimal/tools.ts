import type { MCPServer } from "@openai/agents";
import type { ChatEvent, ChatHost, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import { withHostMeta, withReferenceGate } from "../adapters/resolving-mcp-server.js";
import { errorFields, flowLog, toolResultFields } from "../flow-log.js";

// Existing registry names only. No new tool definitions, schemas, or handlers.
export const DEFAULT_TOOLS = [
  "read_chain", "lookup_token", "get_abi", "get_sol_code", "fiat_fetch",
  "build_txn", "build_smart_txn", "reference_calculator", "resolve", "extract",
  "propose_transaction", "simulation_result", "execution_status", "execution_transactions",
] as const;
export const BUILDER_TOOLS = new Set(["build_txn", "build_smart_txn"]);
export const PREPARE_TOOLS = new Set(["propose_transaction"]);
type Content = Awaited<ReturnType<MCPServer["callTool"]>>;
export interface Observation { tool: string; result: unknown; failed: boolean }

export interface BuiltStep {
  readonly kind: "native_transfer" | "erc20_transfer" | "contract_call";
  readonly to: string;
  readonly value: string;
  readonly data: string;
}

interface TurnExecutionContext {
  readonly chainId?: number;
  readonly accountAddress?: string;
}

export function contentValue(content: Content): unknown {
  const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  try { return JSON.parse(text); } catch { return text; }
}
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const resultContent = (value: unknown): Content => [{ type: "text", text: JSON.stringify(value) }];
export const safeTrace = (value: unknown): string => {
  const hiddenKeys = /secret|password|private.?key|api.?key|authorization|access.?token|refresh.?token|signature|mnemonic|seed.?phrase/i;
  const cleaned = JSON.stringify(value, (key, item) => hiddenKeys.test(key) ? '[redacted]' : item);
  return (cleaned ?? String(value)).replace(/\b0x[0-9a-fA-F]{64}\b/g, '[redacted]').slice(0, 4000);
};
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

/** Per invocation, never shared between users. Uses the original tool names and schemas. */
export function turnTools(opts: {
  server: MCPServer; references: ReferenceGate; host: ChatHost; allowedTools: readonly string[];
  observations: Observation[]; onStart(): void; onEnd(failed: boolean): void;
  onTrace?(details: Extract<ChatEvent, { type: 'trace' }>['details']): void;
}): MCPServer & { clearBuffer(): void } {
  const { server, host, observations } = opts;
  const allowed = new Set(opts.allowedTools);
  let proposalAttempted = false;
  let preparationStopped = false;
  let preparationInFlight = false;
  let bufferFrozen = false;
  let builderFailed = false;
  const builtSteps: BuiltStep[] = [];
  const cachedByCallId = new Map<string, Content>();
  let builderQueue: Promise<void> = Promise.resolve();
  let lockedContext: TurnExecutionContext | undefined;

  const allowedChainSet = host.allowedChains && host.allowedChains.length > 0
    ? new Set(host.allowedChains.map((c) => c.chainId))
    : undefined;

  function extractAccountAddress(raw: unknown): string | undefined {
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    if (raw && typeof raw === "object" && typeof (raw as { address?: unknown }).address === "string") {
      return (raw as { address: string }).address.trim();
    }
    return undefined;
  }

  function resolveOrValidateContext(args: Record<string, unknown> | null):
    | { ok: true; context: TurnExecutionContext }
    | { ok: false; code: string; message: string } {
    const reqChainId = typeof args?.chainId === "number" ? args.chainId : undefined;
    const reqAccount = extractAccountAddress(args?.account);

    if (!lockedContext) {
      // First builder or proposal call locks the turn's execution context.
      const effectiveChainId = reqChainId ?? host.walletChainId;
      if (reqChainId !== undefined) {
        if (allowedChainSet && !allowedChainSet.has(reqChainId)) {
          return { ok: false, code: "UNSUPPORTED_CHAIN", message: `Chain ${reqChainId} is not in allowed chains.` };
        }
        if (!allowedChainSet && host.walletChainId !== undefined && reqChainId !== host.walletChainId) {
          return { ok: false, code: "UNSUPPORTED_CHAIN", message: `Chain ${reqChainId} does not match connected chain ${host.walletChainId}.` };
        }
      }
      const effectiveAccount = reqAccount ?? host.walletAddress;
      if (reqAccount !== undefined && host.walletAddress && reqAccount.toLowerCase() !== host.walletAddress.toLowerCase()) {
        return { ok: false, code: "ACCOUNT_NOT_OWNED", message: "Requested account does not match the connected wallet." };
      }
      lockedContext = Object.freeze({
        ...(effectiveChainId !== undefined ? { chainId: effectiveChainId } : {}),
        ...(effectiveAccount !== undefined ? { accountAddress: effectiveAccount } : {}),
      });
      return { ok: true, context: lockedContext };
    }

    if (reqChainId !== undefined && lockedContext.chainId !== undefined && reqChainId !== lockedContext.chainId) {
      return { ok: false, code: "CONFLICTING_EXECUTION_CONTEXT", message: `Chain ${reqChainId} conflicts with established turn chain ${lockedContext.chainId}.` };
    }
    if (reqAccount !== undefined && lockedContext.accountAddress && reqAccount.toLowerCase() !== lockedContext.accountAddress.toLowerCase()) {
      return { ok: false, code: "CONFLICTING_EXECUTION_CONTEXT", message: "Requested account conflicts with established turn wallet." };
    }
    return { ok: true, context: lockedContext };
  }

  function callIdFrom(meta: unknown, options: unknown): string | undefined {
    const m = object(meta);
    const o = object(options);
    const raw = m.callId ?? m.requestId ?? o.callId ?? o.requestId;
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  }

  async function runSerializedBuilder(
    name: string,
    args: Record<string, unknown> | null,
    meta: Parameters<MCPServer["callTool"]>[2],
    options: Parameters<MCPServer["callTool"]>[3],
  ): Promise<Content> {
    const run = builderQueue.then(async () => {
      if (bufferFrozen) {
        return resultContent({ error: { code: "BUFFER_FROZEN", message: "Transaction buffer is frozen after proposal." } });
      }
      const callId = callIdFrom(meta, options);
      if (callId && cachedByCallId.has(callId)) {
        return cachedByCallId.get(callId)!;
      }

      const ctxCheck = resolveOrValidateContext(args);
      if (!ctxCheck.ok) {
        builderFailed = true;
        return resultContent({ error: { code: ctxCheck.code, message: ctxCheck.message } });
      }

      const enrichedArgs: Record<string, unknown> = {
        ...(args ?? {}),
        ...(ctxCheck.context.chainId !== undefined ? { chainId: ctxCheck.context.chainId } : {}),
      };
      const content = await server.callTool(name, enrichedArgs, meta, options);
      const parsed = object(contentValue(content));
      if (parsed.error) {
        builderFailed = true;
        return content;
      }

      const kind = parsed.kind === "native_transfer" || parsed.kind === "erc20_transfer" || parsed.kind === "contract_call"
        ? parsed.kind
        : undefined;
      if (!kind || typeof parsed.to !== "string" || typeof parsed.value !== "string" || typeof parsed.data !== "string") {
        builderFailed = true;
        return resultContent({ error: { code: "INVALID_BUILDER_OUTPUT", message: "Builder did not return a valid transaction step." } });
      }

      const stepIndex = builtSteps.length + 1;
      builtSteps.push({ kind, to: parsed.to, value: parsed.value, data: parsed.data });
      const minimal = resultContent({ status: "built", stepIndex, kind });
      if (callId) cachedByCallId.set(callId, minimal);
      return minimal;
    });
    builderQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  type ListedTool = Awaited<ReturnType<MCPServer["listTools"]>>[number];
  function modelFacingTool(tool: ListedTool): ListedTool {
    if (tool.name !== "propose_transaction" || !tool.inputSchema || typeof tool.inputSchema !== "object") return tool;
    const { steps: _omitted, ...properties } = tool.inputSchema.properties ?? {};
    const required = Array.isArray(tool.inputSchema.required)
      ? tool.inputSchema.required.filter((k) => k !== "steps")
      : tool.inputSchema.required;
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties,
        required,
      },
    };
  }

  const raw: MCPServer = {
    name: server.name, cacheToolsList: false,
    connect: () => server.connect(), close: async () => {},
    invalidateToolsCache: () => server.invalidateToolsCache(),
    listTools: async () => (await server.listTools()).filter((t) => allowed.has(t.name)).map(modelFacingTool),
    async callTool(name, args, meta, options) {
      if (!allowed.has(name)) return resultContent({ error: { code: "TOOL_NOT_ALLOWED", message: "This tool is not enabled." } });
      if (BUILDER_TOOLS.has(name)) {
        return runSerializedBuilder(name, args, meta, options);
      }
      if (PREPARE_TOOLS.has(name)) {
        const mode = object(args).mode === "simulate" ? "simulate" : "propose";
        if (proposalAttempted || preparationStopped || preparationInFlight) return resultContent({ error: {
          code: "PREPARATION_STOPPED", message: "A preparation was already stopped or a proposal was attempted. Check Activity before retrying.",
        } });
        if (args && "steps" in args && args.steps !== undefined) {
          preparationStopped = true;
          return resultContent({ error: { code: "INVALID_INPUT", message: "Transaction steps cannot be supplied or overridden by the model." } });
        }
        // Set synchronously before any await so simultaneous calls cannot both pass the gate.
        preparationInFlight = true;
        try {
          // Wait for any in-flight serialized builder calls before reading the buffer.
          await builderQueue;
          const ctxCheck = resolveOrValidateContext(args);
          if (!ctxCheck.ok) {
            preparationStopped = true;
            return resultContent({ error: { code: ctxCheck.code, message: ctxCheck.message } });
          }
          if (builderFailed) {
            preparationStopped = true;
            return resultContent({ error: { code: "UNRESOLVED_BUILDER_FAILURE", message: "One or more transaction builder calls failed in this turn." } });
          }
          if (builtSteps.length === 0) {
            preparationStopped = true;
            return resultContent({ error: { code: "EMPTY_TRANSACTION_BUFFER", message: "No transactions have been built in this turn. Call build_txn or build_smart_txn first." } });
          }
          if (mode === "propose") proposalAttempted = true;
          bufferFrozen = true;
          const proposalArgs: Record<string, unknown> = {
            mode,
            ...(ctxCheck.context.chainId !== undefined ? { chainId: ctxCheck.context.chainId } : {}),
            ...(ctxCheck.context.accountAddress !== undefined
              ? { account: { type: "eoa", address: ctxCheck.context.accountAddress } }
              : {}),
            steps: builtSteps.map(({ kind, to, value, data }) => ({ kind, to, value, data })),
          };
          const content = await server.callTool(name, proposalArgs, meta, options);
          const r = object(contentValue(content));
          if (!["awaiting_signature", "simulation_passed"].includes(String(r.status))) preparationStopped = true;
          return content;
        } catch (error) {
          preparationStopped = true;
          throw error;
        } finally {
          preparationInFlight = false;
        }
      }
      return server.callTool(name, args, meta, options);
    },
  };
  const scoped = withReferenceGate(withHostMeta(raw), walletReferences(opts.references, host));
  return {
    ...scoped,
    clearBuffer() {
      builtSteps.length = 0;
      cachedByCallId.clear();
      bufferFrozen = true;
    },
    async callTool(name, args, meta, options) {
      const started = Date.now();
      // Args as the model wrote them, before host placeholder resolution (placeholders, not raw values).
      flowLog("minimal-wallet", host, "tool.start", { tool: name, args: JSON.stringify(args ?? {}) });
      opts.onTrace?.({ kind: 'tool', label: `${name} called`, status: 'running', input: safeTrace(args ?? {}) });
      opts.onStart();
      try {
        const content = await scoped.callTool(name, args, meta, options);
        const result = contentValue(content);
        const r = object(result);
        const failed = Boolean(r.error) || (PREPARE_TOOLS.has(name) && !["awaiting_signature", "simulation_passed"].includes(String(r.status)));
        observations.push({ tool: name, result, failed });
        flowLog("minimal-wallet", host, failed ? "tool.failed" : "tool.end", { tool: name, ...toolResultFields(result), ms: Date.now() - started });
        opts.onTrace?.({ kind: 'tool', label: `${name} ${failed ? 'failed' : 'completed'}`, status: failed ? 'failed' : 'success', output: safeTrace(result), ...(typeof r.ticketId === 'string' ? { ticketId: r.ticketId } : {}) });
        if (name === 'propose_transaction') {
          const simulation = object(r.simulation);
          for (const step of Array.isArray(simulation.steps) ? simulation.steps : []) {
            const report = object(step);
            opts.onTrace?.({
              kind: 'simulation', label: `Transaction ${String(report.stepIndex ?? '?')} simulated`,
              status: report.status === 'success' ? 'success' : 'failed',
              output: safeTrace(report),
              ...(typeof report.stepIndex === 'number' ? { stepIndex: report.stepIndex } : {}),
            });
          }
          if (r.status === 'awaiting_signature' && typeof r.ticketId === 'string') {
            opts.onTrace?.({ kind: 'ticket', label: 'Wallet approval requested', status: 'running', ticketId: r.ticketId, output: 'The prepared transactions are ready for your review.' });
          }
        }
        opts.onEnd(failed);
        return content;
      } catch (error) {
        flowLog("minimal-wallet", host, "tool.error", { tool: name, ...errorFields(error), ms: Date.now() - started });
        opts.onTrace?.({ kind: 'tool', label: `${name} failed`, status: 'failed', output: 'The tool call could not finish.' });
        // Do not expose transport exceptions (potentially URLs/credentials) to the model or chat transcript.
        observations.push({ tool: name, failed: true, result: { error: { code: "TOOL_TRANSPORT_FAILED" } } });
        opts.onEnd(true);
        throw error;
      }
    },
  };
}
