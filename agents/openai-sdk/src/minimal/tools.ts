import type { MCPServer } from "@openai/agents";
import { randomUUID } from 'node:crypto';
import type { ChatHost, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import { ExecutionStepSchema, type ExecutionStep } from "../../../../core/src/domain/execution-intent.js";
import { withHostMeta, withReferenceGate } from "../adapters/resolving-mcp-server.js";
import { errorFields, flowLog, toolResultFields } from "../flow-log.js";
import { ReviewWorkflowError, referencesIn, type IntentReview, type QueuedItem, type TransactionWorkflow } from '../../../../core/src/transactions/intent-review.js';
import { reviewPacket } from './reviewer.js';

// Existing registry names; the agent adapter supplies its own queue-facing contract.
export const DEFAULT_TOOLS = [
  "read_chain", "lookup_token", "get_abi", "get_sol_code", "fiat_fetch",
  "build_txn", "build_smart_txn", "reference_calculator", "resolve", "extract",
  "propose_transaction", "simulate_transaction", "simulation_result", "execution_status", "execution_transactions",
] as const;
export const PREPARE_TOOLS = new Set(["propose_transaction", "simulate_transaction", "execute_txn"]);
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
  workflow?: TransactionWorkflow;
  review?(packet: unknown): Promise<IntentReview>;
  request?: string;
  clarifications?: readonly { question: string; answer: string }[];
  onTicket?(ticketId: string): void;
}): TurnTools {
  const { server, host, observations } = opts;
  const allowed = new Set(opts.allowedTools);
  if (opts.workflow && !opts.review) throw new Error('A transaction workflow requires an intent reviewer');
  if (opts.workflow) {
    allowed.delete('propose_transaction');
    if (opts.allowedTools.includes('propose_transaction') || opts.allowedTools.includes('execute_txn')) allowed.add('execute_txn');
  }
  let proposalAttempted = false;
  let preparationStopped = false;
  let preparationInFlight = false;
  let frozen = false;
  let disposed = false;
  let mutations: Promise<unknown> = Promise.resolve();
  const queue: ExecutionStep[] = [];
  const items: QueuedItem[] = [];
  let buildInput: Record<string, unknown> = {};
  let attemptId: string | undefined;
  let review: IntentReview | undefined;
  let rebuilds = 0;
  let published: Content | undefined;
  const clear = () => { queue.length = 0; items.length = 0; };
  const dispose = () => {
    disposed = true;
    clear();
    if (attemptId) opts.workflow?.abandon(attemptId);
    opts.signal?.removeEventListener("abort", dispose);
  };
  if (opts.signal?.aborted) dispose();
  else opts.signal?.addEventListener("abort", dispose, { once: true });
  const raw: MCPServer = {
    name: server.name, cacheToolsList: false,
    connect: () => server.connect(), close: async () => {},
    invalidateToolsCache: () => server.invalidateToolsCache(),
    listTools: async () => {
      const tools = (await server.listTools()).filter((t) => allowed.has(t.name)).map((t) => {
      if (BUILD_TOOLS.has(t.name)) return { ...t, description: t.name === "build_txn"
        ? "Build and queue one unsigned native ETH transfer. value is decimal ETH or its saved placeholder. Returns only status queued and queuedCount; transaction data stays private. Does not simulate, propose, sign or send."
        : "Build and queue one unsigned contract call. Use verified function types and parameter_tags aligned with parameters. Returns only status queued and queuedCount; calldata, call annotations and values stay private. Does not simulate, propose, sign or send." };
      if (!PREPARE_TOOLS.has(t.name)) return t;
      return { ...t,
        description: t.name === "simulate_transaction"
          ? opts.workflow
            ? 'Simulate and review the complete queued batch. Call with {} after all builds. Returns intent review findings, eligibility and exclusions. No ticket is created. On approve for a send request with executable items call execute_txn({}); on rebuild_required rebuild the entire emptied queue; on needs_builder resolve the issue or ask the user; on stop explain the unmet condition without rebuilding.'
            : "Dry-run the complete queued batch in build order using the connected wallet and chain. Call with {} after all builds. Runs policy checks and simulation, stores the result, and creates no ticket. Freezes the queue; later builds are rejected."
          : "Propose the complete queued batch in build order using the connected wallet and chain. Call once with {} after all builds. Runs policy checks and simulation and creates a ticket when eligible; the user reviews and signs in their wallet. Report droppedSteps. Never signs or broadcasts. A preceding dry run is optional and is simulated again here.",
        inputSchema: { type: "object" as const, properties: {}, required: [], additionalProperties: false },
      };
      });
      if (opts.workflow && allowed.has('execute_txn')) tools.push({ name: 'execute_txn',
        description: 'Hand the current approved send attempt to the wallet UI. Call with {} only, after simulation and intent review approve a send request. The host selects the stored simulation and exact executable subset, creates one ticket without resimulation, and notifies the frontend. Never signs or broadcasts. Dry-run requests cannot execute.',
        inputSchema: { type: 'object' as const, properties: {}, required: [], additionalProperties: false } });
      return tools;
    },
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
        items.push({ itemId: randomUUID(), position: items.length + 1, tool: name, input: structuredClone(buildInput), transaction: step });
        return resultContent({ status: "queued", queuedCount: queue.length });
      }
      if (name === 'execute_txn' && opts.workflow) {
        if (args && Object.keys(args).length) return toolError('INVALID_INPUT', 'Call execute_txn with {} only. The host selects the approved simulation.');
        if (published) return published;
        if (!attemptId || review?.decision !== 'approve' || review.mode !== 'send') return toolError('REVIEW_REQUIRED', 'Simulate and obtain an approved send review before execution.');
        try {
          const result = opts.workflow.execute(attemptId);
          published = resultContent(result);
          clear();
          opts.onTicket?.(result.ticketId);
          return published;
        } catch (error) {
          if (!(error instanceof ReviewWorkflowError)) throw error;
          if (error.code === 'REVIEW_EXPIRED') {
            opts.workflow.abandon(attemptId);
            attemptId = undefined;
            review = undefined;
          }
          return toolError(error.code, error.message);
        }
      }
      if (PREPARE_TOOLS.has(name)) {
        if (args && Object.keys(args).length) return toolError("INVALID_INPUT", "Call this tool with {}. Transactions come from the private build queue; the host supplies wallet and chain.");
        if (proposalAttempted || preparationStopped || preparationInFlight) return resultContent({ error: {
          code: "PREPARATION_STOPPED", message: "A preparation was already stopped or a proposal was attempted. Check Activity before retrying.",
        } });
        if (!queue.length) return toolError("QUEUE_EMPTY", "Build the requested transactions before preparing the batch.");
        if (!host.walletAddress || host.walletChainId === undefined) return toolError("CONNECTED_WALLET_REQUIRED", "Connect your wallet and chain before preparing transactions.");
        frozen = true;
        if (opts.workflow && name === 'simulate_transaction') {
          const origins = opts.workflow.origins(referencesIn({ request: opts.request, clarifications: opts.clarifications, inputs: items.map((item) => item.input) }));
          attemptId = opts.workflow.begin({ request: opts.request ?? '', clarifications: opts.clarifications ?? [], items: structuredClone(items), origins });
          review = undefined;
        }
        // Set before awaiting so even simultaneous model calls cannot duplicate a proposal.
        if (name === "propose_transaction") proposalAttempted = true;
        preparationInFlight = true;
      }
      try {
        const content = await server.callTool(name, PREPARE_TOOLS.has(name) ? {
          steps: structuredClone(queue),
        } : args, meta, options);
        const r = object(contentValue(content));
        if (opts.workflow && name === 'simulate_transaction' && attemptId && typeof r.simulationId === 'string') {
          const record = opts.workflow.simulated(attemptId, r.simulationId);
          if (record.result.status === 'internal_error' || record.result.status === 'integrity_failed'
            || (record.result.status === 'simulation_failed' && record.result.errorCode !== null)) {
            opts.workflow.abandon(attemptId);
            preparationStopped = true;
            return content;
          }
          const snapshot = { request: opts.request ?? '', clarifications: opts.clarifications ?? [], items: structuredClone(items),
            origins: opts.workflow.origins(referencesIn({ request: opts.request, clarifications: opts.clarifications, inputs: items.map((item) => item.input) })) };
          const packet = await reviewPacket(snapshot, record, (text) => walletReferences(opts.references, host).maskOutput(text, { userId: host.userId, chatSessionId: host.chatSessionId }));
          review = await opts.review!(packet);
          if (disposed) return toolError('CANCELLED', 'Review stopped; no execution ticket was created.');
          opts.workflow.reviewed(attemptId, review);
          if (review.decision === 'rebuild_required' || review.decision === 'needs_builder') {
            clear();
            if (review.decision === 'rebuild_required' && rebuilds++ >= 3) {
              preparationStopped = true;
              review = { decision: 'stop', mode: review.mode, findings: ['Three construction corrections were exhausted. Nothing was proposed.'] };
            } else frozen = false;
          }
          if (review.decision === 'stop') { clear(); preparationStopped = true; }
          if (review.decision === 'approve' && packet.executableCount === 0) { clear(); preparationStopped = true; }
          return resultContent({ status: 'review_complete', simulationId: r.simulationId, preparationStatus: packet.preparationStatus,
            executableCount: packet.executableCount, review, droppedSteps: record.final.droppedSteps?.map((item) => ({ stepIndex: item.stepIndex, reasonCode: item.reasonCode })) ?? r.droppedSteps ?? [], simulation: r.simulation ?? {},
            outcomes: packet.items.map(({ position, outcome }) => ({ position, ...outcome })),
            ...('reasonCode' in record.result ? { reasonCode: record.result.reasonCode } : {}),
            maximumGasCostWei: packet.maximumGasCostWei });
        }
        if (PREPARE_TOOLS.has(name) && !["awaiting_signature", "simulation_passed"].includes(String(r.status))) preparationStopped = true;
        return content;
      } catch (error) {
        if (PREPARE_TOOLS.has(name)) preparationStopped = true;
        throw error;
      } finally {
        if (PREPARE_TOOLS.has(name)) {
          preparationInFlight = false;
          if (name === "propose_transaction" || preparationStopped) clear();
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
        const invoke = () => {
          if (BUILD_TOOLS.has(name)) {
            const fields = name === 'build_txn' ? ['to', 'value']
              : ['to', 'value', 'function_name', 'input_types', 'output_types', 'parameters', 'parameter_tags'];
            buildInput = structuredClone(Object.fromEntries(fields.filter((key) => args && key in args).map((key) => [key, args![key]])));
          }
          return scoped.callTool(name, args, meta, options);
        };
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
        const failed = Boolean(r.error) || (PREPARE_TOOLS.has(name) && !["awaiting_signature", "simulation_passed", 'review_complete'].includes(String(r.status)));
        if (opts.workflow && !failed && !BUILD_TOOLS.has(name) && !PREPARE_TOOLS.has(name)) {
          const inputRefs = referencesIn(args);
          // Only fields populated by trusted reference producers qualify. Arbitrary web/ABI text must not
          // plant origin records merely by containing strings that look like future placeholders.
          const data = object(r.data);
          const generated = name === 'resolve' && r.status === 'SUCCESS' ? [r.placeholder]
            : name === 'reference_calculator' ? [r.reference]
            : name === 'read_chain' && r.operation === 'account_read' ? [object(data.balance).raw]
            : name === 'read_chain' && r.operation === 'transaction_read' ? [object(data.transaction).value] : [];
          opts.workflow.recordOrigins(generated.filter((ref): ref is string => typeof ref === 'string'
            && /^<Placeholder_(?:Number|Public_address)[1-9]\d*>$/.test(ref) && !inputRefs.includes(ref)).map((ref) => ({
            ref, tool: name, input: structuredClone(args ?? {}), inputRefs,
          })));
        }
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
          clear();
          if (attemptId) opts.workflow?.abandon(attemptId);
        }
        flowLog("minimal-wallet", host, "tool.error", { tool: name, ...errorFields(error), ms: Date.now() - started });
        // Do not expose transport exceptions (potentially URLs/credentials) to the model or chat transcript.
        const result = error instanceof ReviewWorkflowError ? { error: { code: error.code, message: error.message } }
          : { error: { code: 'TOOL_TRANSPORT_FAILED' } };
        observations.push({ tool: name, failed: true, result });
        opts.onEnd(true);
        if (error instanceof ReviewWorkflowError) return resultContent(result);
        throw error;
      }
    },
  };
}
