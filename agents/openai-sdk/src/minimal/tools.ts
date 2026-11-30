import type { MCPServer } from "@openai/agents";
import { randomUUID } from 'node:crypto';
import type { ChatHost, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import { ExecutionStepSchema, type ExecutionStep } from "../../../../core/src/domain/execution-intent.js";
import { getArtifact, getLatestArtifact, type ArtifactRecord } from "../../../../core/src/contracts/store.js";
import { buildRiskReport, riskSummaryLines, type RiskReport } from "../../../../core/src/contracts/risk.js";
import { userDeployAllowed } from "../../../../core/src/contracts/chat_flow_store.js";
import { withHostMeta, withReferenceGate } from "../adapters/resolving-mcp-server.js";
import { errorFields, flowLog, toolResultFields } from "../flow-log.js";
import { ReviewWorkflowError, referencesIn, type IntentReview, type QueuedItem, type TransactionWorkflow } from '../../../../core/src/transactions/intent-review.js';
import { reviewPacket } from './reviewer.js';

// Existing registry names; the agent adapter supplies its own queue-facing contract.
export const DEFAULT_TOOLS = [
  "read_chain", "lookup_token", "get_abi", "get_sol_code", "fiat_fetch",
  "build_txn", "build_smart_txn", "build_standard_contract", "build_custom_contract", "reference_calculator", "resolve", "extract",
  "propose_transaction", "simulate_transaction", "simulation_result", "execution_status", "execution_transactions",
] as const;
/**
 * The input recorded for a queued contract. A poll call ({chainId, jobId}) must not replace the spec from the call that
 * started the build: the reviewer compares this input (name, symbol, features, values) with the user's request, and a bare
 * jobId made it reject a correct contract and force a second, minutes-long generation.
 */
export function contractBuildInput(previous: Record<string, unknown>, args: unknown): Record<string, unknown> {
  const next = structuredClone((args && typeof args === "object" ? args : {}) as Record<string, unknown>);
  const isPoll = typeof next.jobId === "string" && Object.keys(next).every((key) => key === "chainId" || key === "jobId");
  if (isPoll && Object.keys(previous).some((key) => key !== "chainId" && key !== "jobId")) return { ...previous, jobId: next.jobId };
  return next;
}

export const PREPARE_TOOLS = new Set(["propose_transaction", "simulate_transaction", "execute_txn"]);
const BUILD_TOOLS = new Set(["build_txn", "build_smart_txn"]);
/** Design a contract; a built one is queued as its deploy steps, like any other builder. */
const CONTRACT_TOOLS = new Set(["build_standard_contract", "build_custom_contract"]);
/** Host-local tool (Smart Contract Mode only): queue the contract already built in this chat, without rebuilding it. */
export const DEPLOY_BUILT_CONTRACT = "deploy_built_contract";
const DEPLOY_BUILT_CONTRACT_TOOL = {
  name: DEPLOY_BUILT_CONTRACT,
  description: "Queue the smart contract most recently built in THIS chat for deployment, without rebuilding it. Use when the user asks to deploy the contract that was already generated/simulated (\"deploy it\", \"deploy this contract\", or yes to the deploy question). Call with {}; then call simulate_transaction({}). Returns status queued and queuedCount.",
  inputSchema: { type: "object" as const, properties: {}, required: [], additionalProperties: false },
};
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
    resolveArgs: (args, scope, toolName) => base.resolveArgs(
      mapStrings(args, (s) => host.walletAddress ? s.replaceAll("<ConnectedWallet>", host.walletAddress) : s) as typeof args,
      scope,
      toolName,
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
  onSimulation?(simulationId: string): void;
}): TurnTools {
  const { server, host, observations } = opts;
  const allowed = new Set(opts.allowedTools);
  const contractMode = host.contractMode === true;
  // Smart Contract Mode off: the model cannot design or deploy contracts at all.
  if (!contractMode) for (const name of CONTRACT_TOOLS) allowed.delete(name);
  else if (opts.workflow) allowed.add(DEPLOY_BUILT_CONTRACT);
  if (opts.workflow && !opts.review) throw new Error('A transaction workflow requires an intent reviewer');
  if (opts.workflow) {
    allowed.delete('propose_transaction');
    allowed.delete('execute_txn');
  }
  let proposalAttempted = false;
  let preparationStopped = false;
  let preparationInFlight = false;
  let frozen = false;
  // Set when a build/prepare call threw (timeout, transport): the queue was discarded, not prepared.
  let interrupted = false;
  const frozenError = () => interrupted
    ? toolError("BUILD_INTERRUPTED", "The previous build was interrupted before it finished, so this request's queue was discarded. Nothing was queued or prepared. Tell the user to start a new request to try again; do not retry here.")
    : toolError("QUEUE_FROZEN", "Preparation already started. No more transactions can be added in this invocation.");
  let disposed = false;
  let mutations: Promise<unknown> = Promise.resolve();
  const queue: ExecutionStep[] = [];
  /** What is sent to the server on preparation: builder steps as built, a contract as one artifact reference. */
  const payload: unknown[] = [];
  const items: QueuedItem[] = [];
  let buildInput: Record<string, unknown> = {};
  let attemptId: string | undefined;
  let review: IntentReview | undefined;
  let rebuilds = 0;
  const clear = () => { queue.length = 0; payload.length = 0; items.length = 0; };
  const dispose = () => {
    disposed = true;
    clear();
    if (attemptId) opts.workflow?.abandon(attemptId);
    opts.signal?.removeEventListener("abort", dispose);
  };
  if (opts.signal?.aborted) dispose();
  else opts.signal?.addEventListener("abort", dispose, { once: true });
  /** Queue a stored contract artifact's deploy plan (shared by the contract builders and deploy_built_contract). */
  const queueArtifact = (name: string, artifact: ArtifactRecord, built: Record<string, unknown>): Content => {
    if (artifact.chainId !== Number(host.walletChainId) || artifact.ownerAddress.toLowerCase() !== host.walletAddress?.toLowerCase()) {
      return toolError("INVALID_BUILDER_RESULT", "The built contract does not match your connected wallet and chain. Nothing was queued.");
    }
    if (queue.length + artifact.steps.length > MAX_QUEUED_TRANSACTIONS) return toolError("QUEUE_FULL", "A request may contain at most 10 transactions.");
    const steps: ExecutionStep[] = [];
    for (const planned of artifact.steps) {
      const parsed = ExecutionStepSchema.safeParse({ kind: planned.kind, to: planned.to, value: "0", data: planned.data });
      if (!parsed.success) return toolError("INVALID_BUILDER_RESULT", "The contract's deploy plan is not a valid transaction. Nothing was queued.");
      steps.push(parsed.data);
    }
    const input = structuredClone(buildInput);
    steps.forEach((step, index) => {
      queue.push(step);
      items.push({ itemId: randomUUID(), position: items.length + 1, tool: name, input: { ...input, upgradeable: built.upgradeable, deployStep: `${index + 1}/${steps.length}${artifact.steps[index]?.label ? ` (${artifact.steps[index]!.label})` : ""}` }, transaction: step });
    });
    payload.push({ kind: "contract_deploy", artifactId: built.artifactId });
    return resultContent({
      status: "queued", queuedCount: queue.length, artifactId: built.artifactId, origin: built.origin, contractType: built.contractType,
      features: built.features, upgradeable: built.upgradeable, deploySteps: steps.length,
      ...(built.risk ? { risk: built.risk } : {}),
      next: (name === DEPLOY_BUILT_CONTRACT ? "The already-built contract is queued (nothing was rebuilt). Call simulate_transaction({}) now. " : "The contract is queued. ") + (typeof built.risk === "object" && built.risk !== null
        // The full report is added to the final reply automatically (agent.ts contractSummary): the model must NOT
        // copy it, or the user sees every line twice. It gets the report only so it never contradicts it.
        ? `The full test and vulnerability report below is shown to the user automatically after the simulation: do NOT repeat or paraphrase it line by line. If you say anything about it, use ONE short sentence saying how many tests found a possible problem in the contract (do NOT mention any score or number out of 100; tests that broke in their own setup are NOT failures and NOT vulnerabilities, never count or describe them as such), and never contradict it (never say "nothing was found" or "passed" for anything it lists as failed):\n${riskSummaryLines(built.risk as RiskReport).join("\n")}\n`
        : "Briefly note what will be created and that the code can be viewed with the Show code button in the chat header. ") +
        "Then call simulate_transaction({}) after any other builds. Do not call propose_transaction.",
    });
  };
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
            ? 'Simulate and review the complete queued batch. Call with {} after all builds. Returns intent review findings, eligibility and exclusions. The host automatically publishes approved send results to the wallet; dry runs produce reviewed previews. On rebuild_required rebuild the entire emptied queue; on cannot_proceed report the reason without asking a question. Report advisory warnings and exclusions.'
            : "Dry-run the complete queued batch in build order using the connected wallet and chain. Call with {} after all builds. Runs policy checks and simulation, stores the result, and creates no ticket. Freezes the queue; later builds are rejected."
          : "Propose the complete queued batch in build order using the connected wallet and chain. Call once with {} after all builds. Runs policy checks and simulation and creates a ticket when eligible; the user reviews and signs in their wallet. Report droppedSteps. Never signs or broadcasts. A preceding dry run is optional and is simulated again here.",
        inputSchema: { type: "object" as const, properties: {}, required: [], additionalProperties: false },
      };
      });

      return contractMode && opts.workflow ? [...tools, DEPLOY_BUILT_CONTRACT_TOOL] : tools;
    },
    async callTool(name, args, meta, options) {
      if (!allowed.has(name)) return resultContent({ error: { code: "TOOL_NOT_ALLOWED", message: "This tool is not enabled." } });
      if (disposed) return toolError("CANCELLED", "This invocation has ended; its transaction queue was discarded.");
      if (name === DEPLOY_BUILT_CONTRACT) {
        if (!contractMode || !opts.workflow) return toolError("CONTRACT_MODE_OFF", "Smart Contract Mode is off. Ask the user to turn on Smart Contract Mode and send the request again.");
        if (frozen) return frozenError();
        if (!host.walletAddress || host.walletChainId === undefined) return toolError("CONNECTED_WALLET_REQUIRED", "Connect your wallet and chain before deploying a contract.");
        const artifact = getLatestArtifact(host.userId, host.chatSessionId);
        if (!artifact) return toolError("NO_BUILT_CONTRACT", "No smart contract has been built in this chat yet. Ask the user what contract to create.");
        // The user's own (pasted) code: only the exact plan they confirmed in this chat, re-verified by hash. The model
        // cannot choose, change or re-confirm it.
        if (artifact.origin === "user" && !userDeployAllowed(host.userId, host.chatSessionId, artifact.id, artifact.steps)) {
          return toolError("DEPLOY_NOT_CONFIRMED", "The uploaded contract has not been confirmed for deployment. Tell the user to reply yes to the deploy question (in Deploy mode). Do not call this tool again in this turn.");
        }
        if (queue.some((step) => artifact.steps.some((planned) => planned.data.toLowerCase() === String(step.data).toLowerCase()))) {
          return toolError("ALREADY_QUEUED", "This contract is already queued. Call simulate_transaction({}).");
        }
        // Privacy: the stored spec holds RESOLVED values (real names/symbols/addresses the firewall had replaced). This
        // input goes to the reviewer LLM, so record only fixed-vocabulary fields, never anything from artifact.spec.
        buildInput = { artifactId: artifact.id, contractType: artifact.contractType, origin: artifact.origin,
          features: [...artifact.expectations.featuresOn], upgradeable: artifact.expectations.upgradeable };
        return queueArtifact(name, artifact, { artifactId: artifact.id, origin: artifact.origin, contractType: artifact.contractType,
          features: artifact.expectations.featuresOn, upgradeable: artifact.expectations.upgradeable,
          // AI-generated code keeps its test/scan report when deployed later, so it is never described as OpenZeppelin.
          ...(artifact.origin === "rag"
            ? { risk: buildRiskReport(artifact.reports, Array.isArray(artifact.reports["untested_requirements"]) ? artifact.reports["untested_requirements"] as string[] : []) }
            : {}) });
      }
      if (CONTRACT_TOOLS.has(name)) {
        if (frozen) return frozenError();
        const content = await server.callTool(name, args, meta, options);
        if (disposed) return toolError("CANCELLED", "The request stopped; no contract was queued.");
        const built = object(contentValue(content));
        // needs_fix / needs_clarification / generating / failed go back to the model unchanged.
        if (built.error || built.status !== "built" || typeof built.artifactId !== "string") return content;
        if (!host.walletAddress || host.walletChainId === undefined) return toolError("CONNECTED_WALLET_REQUIRED", "Connect your wallet and chain before deploying a contract.");
        const artifact = getArtifact(built.artifactId, host.userId);
        if (!artifact) return toolError("INVALID_BUILDER_RESULT", "The built contract does not match your connected wallet and chain. Nothing was queued.");
        return queueArtifact(name, artifact, built);
      }
      if (BUILD_TOOLS.has(name)) {
        if (frozen) return frozenError();
        if (queue.length >= MAX_QUEUED_TRANSACTIONS) return toolError("QUEUE_FULL", "A request may contain at most 10 transactions.");
        const content = await server.callTool(name, args, meta, options);
        if (disposed) return toolError("CANCELLED", "The request stopped; no transaction was queued.");
        const receipt = object(contentValue(content));
        if (receipt.error) return content;
        const step = transactionStep(name, receipt);
        if (!step) return toolError("INVALID_BUILDER_RESULT", "The builder did not return a valid unsigned transaction. Nothing was queued.");
        queue.push(step);
        payload.push(step);
        items.push({ itemId: randomUUID(), position: items.length + 1, tool: name, input: structuredClone(buildInput), transaction: step });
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
          steps: structuredClone(payload),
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
          // Legacy reviewers remain supported, but cannot request clarification or authorize unclear sends.
          if (review.decision === 'needs_builder' || review.decision === 'stop') review = { ...review, decision: 'cannot_proceed' };
          if (review.mode === 'unclear') review = { ...review, mode: 'dry_run' };
          if (disposed) return toolError('CANCELLED', 'Review stopped; no execution ticket was created.');
          opts.workflow.reviewed(attemptId, review);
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
                const result = opts.workflow.execute(attemptId);
                execution = { ...result };
                opts.observations.push({ tool: 'execute_txn', result: { ...result, review }, failed: false });
                clear();
                opts.onTicket?.(result.ticketId);
              } catch (error) {
                if (!(error instanceof ReviewWorkflowError)) throw error;
                if (error.code === 'REVIEW_EXPIRED') { opts.workflow.abandon(attemptId); attemptId = undefined; review = undefined; }
                return toolError(error.code, error.message);
              }
            }
          }
          return resultContent({ ...execution, status: 'review_complete', simulationId: r.simulationId, preparationStatus: packet.preparationStatus,
            executableCount: packet.executableCount, review, ...(review.decision === 'cannot_proceed' ? { error: { code: 'INTENT_REVIEW_CANNOT_PROCEED' }, message: review.findings.join(' ') } : {}), droppedSteps: record.final.droppedSteps?.map((item) => ({ stepIndex: item.stepIndex, reasonCode: item.reasonCode })) ?? r.droppedSteps ?? [], simulation: r.simulation ?? {},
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
          if (CONTRACT_TOOLS.has(name)) buildInput = contractBuildInput(buildInput, args);
          return scoped.callTool(name, args, meta, options);
        };
        // Reserve order before placeholder resolution, which can itself be asynchronous.
        // Lookups remain independent; only builders and preparation mutate this queue.
        let pending: Promise<Content>;
        if (BUILD_TOOLS.has(name) || CONTRACT_TOOLS.has(name) || name === DEPLOY_BUILT_CONTRACT || PREPARE_TOOLS.has(name)) {
          pending = mutations.then(invoke);
          mutations = pending.catch(() => {});
        } else pending = invoke();
        const content = await pending;
        const result = contentValue(content);
        const r = object(result);
        const failed = Boolean(r.error) || (CONTRACT_TOOLS.has(name) && r.status === "failed") || (PREPARE_TOOLS.has(name) && !["awaiting_signature", "simulation_passed", 'review_complete'].includes(String(r.status)));
        if (opts.workflow && !failed && !BUILD_TOOLS.has(name) && !CONTRACT_TOOLS.has(name) && name !== DEPLOY_BUILT_CONTRACT && !PREPARE_TOOLS.has(name)) {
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
        if (BUILD_TOOLS.has(name) || CONTRACT_TOOLS.has(name) || name === DEPLOY_BUILT_CONTRACT || PREPARE_TOOLS.has(name)) {
          // A transport or masking exception leaves the model uncertain whether the operation completed.
          // Discard this invocation's batch rather than allow a retry to duplicate an unseen queued item.
          frozen = true;
          interrupted = true;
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
