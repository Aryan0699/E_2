import type { MCPServer } from "@openai/agents";
import type { ChatHost, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import { ExecutionStepSchema, type ExecutionStep } from "../../../../core/src/domain/execution-intent.js";
import { withHostMeta, withReferenceGate } from "../adapters/resolving-mcp-server.js";
import { errorFields, flowLog, toolResultFields } from "../flow-log.js";

// Existing registry names; the agent adapter supplies its own queue-facing contract.
export const DEFAULT_TOOLS = [
  "read_chain", "lookup_token", "get_abi", "get_sol_code", "fiat_fetch",
  "build_txn", "build_smart_txn", "reference_calculator", "resolve", "extract",
  "propose_transaction", "simulate_transaction", "simulation_result", "execution_status", "execution_transactions",
] as const;
export const PREPARE_TOOLS = new Set(["propose_transaction", "simulate_transaction"]);
const BUILD_TOOLS = new Set(["build_txn", "build_smart_txn"]);
const MAX_QUEUED_TRANSACTIONS = 10;
type Content = Awaited<ReturnType<MCPServer["callTool"]>>;
export interface Observation { tool: string; result: unknown; failed: boolean }

export function contentValue(content: Content): unknown {
  const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  try { return JSON.parse(text); } catch { return text; }
}
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const resultContent = (value: unknown): Content => [{ type: "text", text: JSON.stringify(value) }];
const toolError = (code: string, message: string): Content => resultContent({ error: { code, message } });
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

/** Consume the private builder receipt, before output masking or model observations. */
function transactionStep(tool: string, receipt: Record<string, unknown>): ExecutionStep | null {
  const value = typeof receipt.value === "string" && /^0x[0-9a-f]+$/i.test(receipt.value)
    ? BigInt(receipt.value).toString(10) : receipt.value;
  const native = tool === "build_txn";
  const transfer = !native && value === "0" && typeof receipt.data === "string"
    && /^0xa9059cbb[0-9a-f]{128}$/i.test(receipt.data);
  const parsed = ExecutionStepSchema.safeParse({
    kind: native ? "native_transfer" : transfer ? "erc20_transfer" : "contract_call",
    to: receipt.to, value, data: native ? "0x" : receipt.data,
    ...(!native && receipt.call !== undefined ? { call: receipt.call } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export interface TurnTools extends MCPServer {
  /** Discard private unsigned data when the invocation ends, without closing the shared transport. */
  dispose(): void;
}

/** Per invocation, never shared between users or carried into a clarification turn. */
export function turnTools(opts: {
  server: MCPServer; references: ReferenceGate; host: ChatHost; allowedTools: readonly string[];
  observations: Observation[]; signal?: AbortSignal; onStart(): void; onEnd(failed: boolean): void;
}): TurnTools {
  const { server, host, observations } = opts;
  const allowed = new Set(opts.allowedTools);
  let proposalAttempted = false;
  let preparationStopped = false;
  let preparationInFlight = false;
  let frozen = false;
  let disposed = false;
  let mutations: Promise<unknown> = Promise.resolve();
  const queue: ExecutionStep[] = [];
  const dispose = () => {
    disposed = true;
    queue.length = 0;
    opts.signal?.removeEventListener("abort", dispose);
  };
  if (opts.signal?.aborted) dispose();
  else opts.signal?.addEventListener("abort", dispose, { once: true });
  const raw: MCPServer = {
    name: server.name, cacheToolsList: false,
    connect: () => server.connect(), close: async () => {},
    invalidateToolsCache: () => server.invalidateToolsCache(),
    listTools: async () => (await server.listTools()).filter((t) => allowed.has(t.name)).map((t) => {
      if (BUILD_TOOLS.has(t.name)) return { ...t, description: t.name === "build_txn"
        ? "Build and queue one unsigned native ETH transfer. value is decimal ETH or its saved placeholder. Returns only status queued and queuedCount; transaction data stays private. Does not simulate, propose, sign or send."
        : "Build and queue one unsigned contract call. Use verified function types and parameter_tags aligned with parameters. Returns only status queued and queuedCount; calldata, call annotations and values stay private. Does not simulate, propose, sign or send." };
      if (!PREPARE_TOOLS.has(t.name)) return t;
      return { ...t,
        description: t.name === "simulate_transaction"
          ? "Dry-run the complete queued batch in build order using the connected wallet and chain. Call with {} after all builds. Runs policy checks and simulation, stores the result, and creates no ticket. Freezes the queue; later builds are rejected."
          : "Propose the complete queued batch in build order using the connected wallet and chain. Call once with {} after all builds. Runs policy checks and simulation and creates a ticket when eligible; the user reviews and signs in their wallet. Report droppedSteps. Never signs or broadcasts. A preceding dry run is optional and is simulated again here.",
        inputSchema: { type: "object" as const, properties: {}, required: [], additionalProperties: false },
      };
    }),
    async callTool(name, args, meta, options) {
      if (!allowed.has(name)) return resultContent({ error: { code: "TOOL_NOT_ALLOWED", message: "This tool is not enabled." } });
      if (disposed) return toolError("CANCELLED", "This invocation has ended; its transaction queue was discarded.");
      if (BUILD_TOOLS.has(name)) {
        if (frozen) return toolError("QUEUE_FROZEN", "Preparation already started. No more transactions can be added in this invocation.");
        if (queue.length >= MAX_QUEUED_TRANSACTIONS) return toolError("QUEUE_FULL", "A request may contain at most 10 transactions.");
        const content = await server.callTool(name, args, meta, options);
        if (disposed) return toolError("CANCELLED", "The request stopped; no transaction was queued.");
        const receipt = object(contentValue(content));
        if (receipt.error) return content;
        const step = transactionStep(name, receipt);
        if (!step) return toolError("INVALID_BUILDER_RESULT", "The builder did not return a valid unsigned transaction. Nothing was queued.");
        queue.push(step);
        return resultContent({ status: "queued", queuedCount: queue.length });
      }
      if (PREPARE_TOOLS.has(name)) {
        if (args && Object.keys(args).length) return toolError("INVALID_INPUT", "Call this tool with {}. Transactions come from the private build queue; the host supplies wallet and chain.");
        if (proposalAttempted || preparationStopped || preparationInFlight) return resultContent({ error: {
          code: "PREPARATION_STOPPED", message: "A preparation was already stopped or a proposal was attempted. Check Activity before retrying.",
        } });
        if (!queue.length) return toolError("QUEUE_EMPTY", "Build the requested transactions before preparing the batch.");
        if (!host.walletAddress || host.walletChainId === undefined) return toolError("CONNECTED_WALLET_REQUIRED", "Connect your wallet and chain before preparing transactions.");
        frozen = true;
        // Set before awaiting so even simultaneous model calls cannot duplicate a proposal.
        if (name === "propose_transaction") proposalAttempted = true;
        preparationInFlight = true;
      }
      try {
        const content = await server.callTool(name, PREPARE_TOOLS.has(name) ? {
          steps: structuredClone(queue),
        } : args, meta, options);
        const r = object(contentValue(content));
        if (PREPARE_TOOLS.has(name) && !["awaiting_signature", "simulation_passed"].includes(String(r.status))) preparationStopped = true;
        return content;
      } catch (error) {
        if (PREPARE_TOOLS.has(name)) preparationStopped = true;
        throw error;
      } finally {
        if (PREPARE_TOOLS.has(name)) {
          preparationInFlight = false;
          if (name === "propose_transaction" || preparationStopped) queue.length = 0;
        }
      }
    },
  };
  const scoped = withReferenceGate(withHostMeta(raw), walletReferences(opts.references, host));
  return {
    ...scoped,
    dispose,
    close: async () => { dispose(); },
    async callTool(name, args, meta, options) {
      const started = Date.now();
      // Args as the model wrote them, before host placeholder resolution (placeholders, not raw values).
      flowLog("minimal-wallet", host, "tool.start", { tool: name, args: JSON.stringify(args ?? {}) });
      opts.onStart();
      try {
        const invoke = () => scoped.callTool(name, args, meta, options);
        // Reserve order before placeholder resolution, which can itself be asynchronous.
        // Lookups remain independent; only builders and preparation mutate this queue.
        let pending: Promise<Content>;
        if (BUILD_TOOLS.has(name) || PREPARE_TOOLS.has(name)) {
          pending = mutations.then(invoke);
          mutations = pending.catch(() => {});
        } else pending = invoke();
        const content = await pending;
        const result = contentValue(content);
        const r = object(result);
        const failed = Boolean(r.error) || (PREPARE_TOOLS.has(name) && !["awaiting_signature", "simulation_passed"].includes(String(r.status)));
        observations.push({ tool: name, result, failed });
        flowLog("minimal-wallet", host, failed ? "tool.failed" : "tool.end", { tool: name, ...toolResultFields(result), ms: Date.now() - started });
        opts.onEnd(failed);
        return content;
      } catch (error) {
        if (BUILD_TOOLS.has(name) || PREPARE_TOOLS.has(name)) {
          // A transport or masking exception leaves the model uncertain whether the operation completed.
          // Discard this invocation's batch rather than allow a retry to duplicate an unseen queued item.
          frozen = true;
          preparationStopped = true;
          queue.length = 0;
        }
        flowLog("minimal-wallet", host, "tool.error", { tool: name, ...errorFields(error), ms: Date.now() - started });
        // Do not expose transport exceptions (potentially URLs/credentials) to the model or chat transcript.
        observations.push({ tool: name, failed: true, result: { error: { code: "TOOL_TRANSPORT_FAILED" } } });
        opts.onEnd(true);
        throw error;
      }
    },
  };
}
