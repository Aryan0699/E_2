import type { MCPServer } from "@openai/agents";
import { randomUUID } from 'node:crypto';
import type { ChatEvent, ChatHost, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import { ExecutionStepSchema, type ExecutionStep } from "../../../../core/src/domain/execution-intent.js";
import { withHostMeta, withReferenceGate } from "../adapters/resolving-mcp-server.js";
import { errorFields, flowLog, toolResultFields } from "../flow-log.js";
import { ReviewWorkflowError, referencesIn, type IntentReview, type QueuedItem, type ReferenceOrigin, type TransactionWorkflow } from '../../../../core/src/transactions/intent-review.js';
import { reviewPacket } from './reviewer.js';

// Existing registry names; the agent adapter supplies its own queue-facing contract.
export const DEFAULT_TOOLS = [
  "read_chain", "lookup_token", "get_abi", "get_sol_code", "fiat_fetch",
  "build_txn", "build_smart_txn", "swap_tokens", "to_base_units", "reference_calculator", "resolve", "extract",
  "propose_transaction", "simulate_transaction", "simulation_result", "execution_status", "execution_transactions",
] as const;
export const PREPARE_TOOLS = new Set(["propose_transaction", "simulate_transaction", "execute_txn"]);
const BUILD_TOOLS = new Set(["build_txn", "build_smart_txn", "swap_tokens"]);
type Content = Awaited<ReturnType<MCPServer["callTool"]>>;
export interface Observation { tool: string; result: unknown; failed: boolean; args?: unknown }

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

export const safeTrace = (value: unknown): string => {
  const hiddenKeys = /secret|password|private.?key|api.?key|authorization|access.?token|refresh.?token|signature|mnemonic|seed.?phrase/i;
  const cleaned = JSON.stringify(value, (key, item) => hiddenKeys.test(key) ? '[redacted]' : item);
  return (cleaned ?? String(value)).replace(/\b0x[0-9a-fA-F]{64}\b/g, '[redacted]').slice(0, 4000);
};

/** Per invocation, never shared between users or carried into a clarification turn. */
export function turnTools(opts: {
  server: MCPServer; references: ReferenceGate; host: ChatHost; allowedTools: readonly string[];
  observations: Observation[]; signal?: AbortSignal; onStart(): void; onEnd(failed: boolean): void;
  workflow?: TransactionWorkflow;
  workflowFor?(host: ChatHost): TransactionWorkflow;
  review?(packet: unknown): Promise<IntentReview>;
  request?: string;
  workflowContext?: import('../../../../core/src/transactions/intent-review.js').WorkflowContext;
  clarifications?: readonly { question: string; answer: string }[];
  /** Same context the builder model received (earlier chat messages and subtask conversation), already masked. */
  builderContext?: { history: unknown[]; conversation: unknown[] };
  onTicket?(ticketId: string, mode: 'wallet' | 'autopay', title?: string): void;
  onSimulation?(simulationId: string): void;
  onTrace?(details: Extract<ChatEvent, { type: 'trace' }>['details']): void;
}): TurnTools {
  const { server, observations } = opts;
  let host = { ...opts.host };
  let workflow = opts.workflow ?? opts.workflowFor?.(host);
  const allowed = new Set(opts.allowedTools);
  if (workflow && !opts.review) throw new Error('A transaction workflow requires an intent reviewer');
  if (workflow) {
    allowed.delete('propose_transaction');
    allowed.delete('execute_txn');
  }
  let lockedContext: { chainId?: number; accountAddress?: string } | undefined;
  const cachedByCallId = new Map<string, Content>();
  const allowedChainSet = host.allowedChains?.length ? new Set(host.allowedChains.map((chain) => chain.chainId)) : undefined;
  function lockContext(args: Record<string, unknown> | null): Content | undefined {
    const chainId = typeof args?.chainId === 'number' ? args.chainId : undefined;
    const accountAddress = typeof args?.account === 'string' ? args.account : typeof object(args?.account).address === 'string' ? String(object(args?.account).address) : undefined;
    if (accountAddress && accountAddress.toLowerCase() !== opts.host.walletAddress?.toLowerCase()) return toolError('ACCOUNT_NOT_OWNED', 'The requested account must match the connected wallet.');
    if (lockedContext && chainId !== undefined && chainId !== lockedContext.chainId) return toolError('CONFLICTING_EXECUTION_CONTEXT', 'Do not change the execution chain within a batch.');
    if (!lockedContext) {
      if (chainId !== undefined && (allowedChainSet ? !allowedChainSet.has(chainId) : chainId !== host.walletChainId)) return toolError('UNSUPPORTED_CHAIN', 'The requested chain is not allowed.');
      lockedContext = { chainId: chainId ?? host.walletChainId, accountAddress: host.walletAddress };
      host = { ...host, ...(lockedContext.chainId !== undefined ? { walletChainId: lockedContext.chainId } : {}) };
      if (opts.workflowFor) workflow = opts.workflowFor(host);
    }
    return undefined;
  }
  // The model's short label for the batch (simulate_transaction's optional title), kept as written: placeholders, not values.
  let transactionTitle: string | undefined;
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
  const clear = () => { queue.length = 0; items.length = 0; };
  const dispose = () => {
    disposed = true;
    clear();
    if (attemptId) workflow?.abandon(attemptId);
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
        : t.name === 'swap_tokens' ? t.description
        : "Build and queue one unsigned contract call. Use verified function types and parameter_tags aligned with parameters. Returns only status queued and queuedCount; calldata, call annotations and values stay private. Does not simulate, propose, sign or send." };
      if (!PREPARE_TOOLS.has(t.name)) return t;
      return { ...t,
        description: t.name === "simulate_transaction"
          ? workflow
            ? 'Simulate and review the complete queued batch. Call after all builds with {} or {"title": "<short label>"}. Returns intent review findings, eligibility and exclusions. The host automatically publishes approved send results to the wallet; dry runs produce reviewed previews. On rebuild_required rebuild the entire emptied queue; on cannot_proceed report the reason without asking a question. Report advisory warnings and exclusions.'
            : "Dry-run the complete queued batch in build order using the connected wallet and chain. Call with {} after all builds. Runs policy checks and simulation, stores the result, and creates no ticket. Freezes the queue; later builds are rejected."
          : "Propose the complete queued batch in build order using the connected wallet and chain. Call once with {} after all builds. Runs policy checks and simulation and creates a ticket when eligible; the user reviews and signs in their wallet. Report droppedSteps. Never signs or broadcasts. A preceding dry run is optional and is simulated again here.",
        inputSchema: t.name === 'simulate_transaction'
          ? { type: "object" as const, additionalProperties: false, required: [], properties: {
            title: { type: "string", maxLength: 80, description: 'Short label for this batch shown in Activity, e.g. "Send 0.05 ETH to <Contact_1>" or "Swap 1 ETH to USDC". Copy placeholders exactly; at most 8 words.' },
          } }
          : { type: "object" as const, properties: {}, required: [], additionalProperties: false },
      };
      });

      return tools;
    },
    async callTool(name, args, meta, options) {
      if (!allowed.has(name)) return resultContent({ error: { code: "TOOL_NOT_ALLOWED", message: "This tool is not enabled." } });
      if (disposed) return toolError("CANCELLED", "This invocation has ended; its transaction queue was discarded.");
      if (BUILD_TOOLS.has(name)) {
        if (frozen) return toolError("QUEUE_FROZEN", "Preparation already started. No more transactions can be added in this invocation.");
        const contextError = lockContext(args);
        if (contextError) return contextError;
        const content = await server.callTool(name, { ...args, chainId: lockedContext?.chainId }, meta, options);
        if (disposed) return toolError("CANCELLED", "The request stopped; no transaction was queued.");
        const receipt = object(contentValue(content));
        if (receipt.error) return content;
        const parsed = name === 'swap_tokens' ? ExecutionStepSchema.array().min(1).max(3).safeParse(receipt.steps) : undefined;
        const single = name === 'swap_tokens' ? null : transactionStep(name, receipt);
        const built = parsed?.success ? parsed.data : single ? [single] : null;
        if (!built) return toolError("INVALID_BUILDER_RESULT", "The builder did not return valid unsigned transactions. Nothing was queued.");
        const offset = queue.length;
        for (let i = 0; i < built.length; i++) {
          const step = built[i]!;
          if (step.dependsOn?.some((parent) => parent > i)) return toolError('INVALID_BUILDER_RESULT', 'Invalid construction dependency. Nothing was queued.');
        }
        for (const builtStep of built) {
          const step = { ...builtStep, ...(builtStep.dependsOn ? { dependsOn: builtStep.dependsOn.map((n) => n + offset) } : {}) };
          queue.push(step);
          items.push({ itemId: randomUUID(), position: items.length + 1, tool: name, input: structuredClone(buildInput), transaction: step,
            ...(name === 'swap_tokens' ? { quote: structuredClone(object(receipt.quote)) } : {}) });
        }
        return resultContent({ status: "queued", queuedCount: queue.length, ...(name === 'swap_tokens' ? { addedCount: built.length, slippageBps: object(receipt.quote).slippageBps } : {}) });
      }
      if (PREPARE_TOOLS.has(name)) {
        if (args && Object.keys(args).some((key) => workflow || key !== 'mode')) return toolError("INVALID_INPUT", "Call this tool with {}. Transactions come from the private build queue; the host supplies wallet and chain.");
        if (proposalAttempted || preparationStopped || preparationInFlight) return resultContent({ error: {
          code: "PREPARATION_STOPPED", message: "A preparation was already stopped or a proposal was attempted. Check Activity before retrying.",
        } });
        if (!queue.length) return toolError("QUEUE_EMPTY", "Build the requested transactions before preparing the batch.");
        if (!host.walletAddress || host.walletChainId === undefined) return toolError("CONNECTED_WALLET_REQUIRED", "Connect your wallet and chain before preparing transactions.");
        const contextError = lockContext(args);
        if (contextError) return contextError;
        const accountArgs = await opts.references.resolveArgs({ steps: structuredClone(queue), chainId: host.walletChainId,
          account: { type: 'eoa', address: opts.host.walletAddress } }, { userId: host.userId, chatSessionId: host.chatSessionId,
          ...(host.executionMode ? { executionMode: host.executionMode } : {}), ...(host.autopaySessionRef ? { autopaySessionRef: host.autopaySessionRef } : {}) });
        if (!accountArgs.ok) return toolError(accountArgs.code, accountArgs.message);
        const effective = object(accountArgs.args);
        const address = object(effective.account).address;
        if (typeof address !== 'string' || !/^0x[0-9a-f]{40}$/i.test(address) || typeof effective.chainId !== 'number') return toolError('INVALID_EXECUTION_CONTEXT', 'The trusted account resolver returned an invalid execution context.');
        host = { ...host, walletAddress: address, walletChainId: effective.chainId };
        if (opts.workflowFor) workflow = opts.workflowFor(host);
        frozen = true;
        if (workflow && name === 'simulate_transaction') {
          const origins = workflow.origins(referencesIn({ request: opts.request, clarifications: opts.clarifications, inputs: items.map((item) => item.input) }));
          attemptId = workflow.begin({ request: opts.request ?? '', workflow: opts.workflowContext, clarifications: opts.clarifications ?? [], items: structuredClone(items), origins });
          review = undefined;
        }
        // Set before awaiting so even simultaneous model calls cannot duplicate a proposal.
        if (name === "propose_transaction") proposalAttempted = true;
        preparationInFlight = true;
      }
      try {
        const content = await server.callTool(name, PREPARE_TOOLS.has(name) ? {
          steps: structuredClone(queue), chainId: host.walletChainId, account: { type: 'eoa', address: host.walletAddress },
          ...(name === 'propose_transaction' && args?.mode !== undefined ? { mode: args.mode } : {}),
        } : args, meta, options);
        const r = object(contentValue(content));
        if (workflow && name === 'simulate_transaction' && attemptId && typeof r.simulationId === 'string') {
          const record = workflow.simulated(attemptId, r.simulationId);
          if (record.result.status === 'internal_error' || record.result.status === 'integrity_failed'
            || (record.result.status === 'simulation_failed' && record.result.errorCode !== null)) {
            workflow.abandon(attemptId);
            preparationStopped = true;
            return content;
          }
          const snapshot = { request: opts.request ?? '', workflow: opts.workflowContext, clarifications: opts.clarifications ?? [], items: structuredClone(items),
            origins: workflow.origins(referencesIn({ request: opts.request, clarifications: opts.clarifications, inputs: items.map((item) => item.input) })) };
          const packet = { ...await reviewPacket(snapshot, record, (text) => walletReferences(opts.references, host).maskOutput(text, { userId: host.userId, chatSessionId: host.chatSessionId })),
            // Everything the builder saw: earlier messages plus this turn's tool calls and (masked) results.
            builderContext: { ...(opts.builderContext ?? { history: [], conversation: [] }),
              toolCalls: observations.filter((o) => o.tool !== 'execute_txn').map((o) => ({ tool: o.tool, args: o.args, result: o.result, failed: o.failed })) } };
          review = await opts.review!(packet);
          // Legacy reviewers remain supported, but cannot request clarification or authorize unclear sends.
          if (review.decision === 'needs_builder' || review.decision === 'stop') review = { ...review, decision: 'cannot_proceed' };
          if (opts.workflowContext?.prepareOnly) review = { ...review, mode: 'dry_run' };
          if (review.mode === 'unclear') review = { ...review, mode: 'dry_run' };
          if (disposed) return toolError('CANCELLED', 'Review stopped; no execution ticket was created.');
          workflow.reviewed(attemptId, review);
          if (review.decision === 'rebuild_required') {
            clear();
            if (review.decision === 'rebuild_required' && rebuilds++ >= 3) {
              preparationStopped = true;
              review = { decision: 'cannot_proceed', mode: review.mode, findings: ['Three construction corrections were exhausted. Nothing was proposed.'] };
            } else frozen = false;
          }
          if (review.decision === 'cannot_proceed') { clear(); preparationStopped = true; }
          if (review.decision === 'approve' && packet.executableCount === 0) { clear(); preparationStopped = true; }
          let execution: Record<string, unknown> = {};
          if (review.decision === 'approve') {
            if (review.mode === 'dry_run') opts.onSimulation?.(r.simulationId);
            if (review.mode === 'send' && packet.executableCount > 0) {
              try {
                const result = workflow.execute(attemptId);
                execution = { ...result };
                opts.observations.push({ tool: 'execute_txn', result: { ...result, review, swapSlippageBps: [...new Set(items.flatMap((item) => item.quote ? [item.quote.slippageBps] : []))] }, failed: false });
                clear();
                opts.onTrace?.({ kind: 'ticket', label: host.executionMode === 'autopay' ? 'Reviewed transactions ready for Autopay' : 'Reviewed transactions ready for wallet confirmation', status: 'running', ticketId: result.ticketId });
                opts.onTicket?.(result.ticketId, host.executionMode ?? 'wallet', transactionTitle);
              } catch (error) {
                if (!(error instanceof ReviewWorkflowError)) throw error;
                if (error.code === 'REVIEW_EXPIRED') { workflow.abandon(attemptId); attemptId = undefined; review = undefined; }
                return toolError(error.code, error.message);
              }
            }
          }
          return resultContent({ ...execution, status: 'review_complete', simulationId: r.simulationId, preparationStatus: packet.preparationStatus,
            executableCount: packet.executableCount, review, ...(review.decision === 'cannot_proceed' ? { error: { code: 'INTENT_REVIEW_CANNOT_PROCEED' }, message: review.findings.join(' ') } : {}), droppedSteps: record.final.droppedSteps?.map((item) => ({ stepIndex: item.stepIndex, reasonCode: item.reasonCode })) ?? r.droppedSteps ?? [], simulation: r.simulation ?? {},
            outcomes: packet.items.map(({ position, outcome }) => ({ position, ...outcome })),
            ...('reasonCode' in record.result ? { reasonCode: record.result.reasonCode } : {}),
            maximumGasCostWei: packet.maximumGasCostWei, swapSlippageBps: [...new Set(items.flatMap((item) => item.quote ? [item.quote.slippageBps] : []))] });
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
      opts.onTrace?.({ kind: 'tool', label: `${name} called`, status: 'running', input: safeTrace(args ?? {}) });
      opts.onStart();
      // The title is a label for the user, not a transaction input: take it before placeholder resolution.
      if (name === 'simulate_transaction' && args && 'title' in args) {
        const { title, ...rest } = args;
        if (typeof title === 'string' && title.trim()) transactionTitle = title.trim().slice(0, 120);
        args = rest;
      }
      try {
        const invoke = async () => {
          const rawId = object(meta).callId ?? object(meta).requestId ?? object(options).callId;
          const callId = typeof rawId === 'string' ? rawId : undefined;
          if (BUILD_TOOLS.has(name) && callId && cachedByCallId.has(callId)) return cachedByCallId.get(callId)!;
          if (BUILD_TOOLS.has(name)) {
            const decimalAmount = name === 'swap_tokens' ? args?.amountIn : args?.value;
            if (typeof decimalAmount === 'string' && workflow?.origins(referencesIn(decimalAmount)).some((origin) => origin.ref === decimalAmount && origin.tool === 'to_base_units')) {
              return toolError('INVALID_INPUT', 'This field takes decimal ETH/token amounts, but the reference is already in base units. Use the original decimal reference here; use converted references only in contract atomic-unit parameters.');
            }
            const fields = name === 'build_txn' ? ['to', 'value']
              : name === 'swap_tokens' ? ['tokenIn', 'tokenOut', 'amountIn', 'slippageBps']
              : ['to', 'value', 'function_name', 'input_types', 'output_types', 'parameters', 'parameter_tags'];
            buildInput = structuredClone(Object.fromEntries(fields.filter((key) => args && key in args).map((key) => [key, args![key]])));
          }
          const result = await scoped.callTool(name, args, meta, options);
          if (BUILD_TOOLS.has(name) && callId) cachedByCallId.set(callId, result);
          return result;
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
        if (workflow && !failed && !BUILD_TOOLS.has(name) && !PREPARE_TOOLS.has(name)) {
          const inputRefs = referencesIn(args);
          // Only fields populated by trusted reference producers qualify. Arbitrary web/ABI text must not
          // plant origin records merely by containing strings that look like future placeholders.
          const data = object(r.data);
          const generated = name === 'resolve' && r.status === 'SUCCESS' ? [r.placeholder]
            : name === 'reference_calculator' || name === 'to_base_units' ? [r.reference]
            : name === 'read_chain' && r.operation === 'account_read' ? [object(data.balance).raw]
            : name === 'read_chain' && r.operation === 'transaction_read' ? [object(data.transaction).value] : [];
          workflow.recordOrigins(generated.filter((ref): ref is string => typeof ref === 'string'
            && /^<Placeholder_(?:Number|Public_address)[1-9]\d*>$/.test(ref) && !inputRefs.includes(ref)).map((ref) => ({
            ref, tool: name, input: structuredClone(args ?? {}), inputRefs,
            ...(name === 'to_base_units' && r.outputUnit === 'base_units' ? { output: { unit: 'base_units' as const, asset: object(r.asset) as unknown as NonNullable<ReferenceOrigin['output']>['asset'] } } : {}),
          })));
        }
        observations.push({ tool: name, args: structuredClone(args ?? {}), result, failed });
        if (PREPARE_TOOLS.has(name)) for (const step of Array.isArray(object(r.simulation).steps) ? object(r.simulation).steps as unknown[] : []) {
          const report = object(step);
          opts.onTrace?.({ kind: 'simulation', label: `Transaction ${String(report.stepIndex ?? report.step ?? '?')} simulated`,
            status: report.status === 'success' ? 'success' : 'failed', output: safeTrace(report),
            ...(typeof (report.stepIndex ?? report.step) === 'number' ? { stepIndex: Number(report.stepIndex ?? report.step) } : {}) });
        }
        if (name === 'extract' && !failed && Array.isArray(result) && result.some((page) => object(page).firewall === 'SUSPICIOUS')) {
          opts.onTrace?.({ kind: 'external_firewall', label: 'Web content flagged as suspicious', status: 'warning',
            output: 'Parts of the web pages look like instructions to the assistant. They were masked and passed on as data.' });
        }
        opts.onTrace?.({ kind: 'tool', label: `${name} ${failed ? 'failed' : 'completed'}`, status: failed ? 'failed' : 'success', output: safeTrace(result) });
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
          if (attemptId) workflow?.abandon(attemptId);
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
