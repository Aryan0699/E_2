import type { MCPServer } from "@openai/agents";
import { randomUUID } from 'node:crypto';
import type { ChatEvent, ChatHost, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import { ExecutionStepSchema, type ExecutionStep } from "../../../../core/src/domain/execution-intent.js";
import { getArtifact, getLatestArtifact, type ArtifactRecord } from "../../../../core/src/contracts/store.js";
import { buildRiskReport, riskSummaryLines, type RiskReport } from "../../../../core/src/contracts/risk.js";
import { userDeployAllowed } from "../../../../core/src/contracts/chat_flow_store.js";
import { withHostMeta, withReferenceGate } from "../adapters/resolving-mcp-server.js";
import { errorFields, flowLog, toolResultFields } from "../flow-log.js";
import { ReviewWorkflowError, referencesIn, type IntentReview, type QueuedItem, type ReferenceOrigin, type TransactionWorkflow } from '../../../../core/src/transactions/intent-review.js';
import { reviewPacket } from './reviewer.js';
import { unsupportedOperationExplanation } from './preparation-message.js';
import { explicitlyRequestsSend } from '../shared/send-intent.js';
import { classifyDeployAnswer, DEPLOY_QUESTION } from './deploy-answer.js';

// Existing registry names; the agent adapter supplies its own queue-facing contract.
export const DEFAULT_TOOLS = [
  "read_chain", "lookup_token", "get_abi", "get_sol_code", "fiat_fetch",
  "build_txn", "build_smart_txn", "build_standard_contract", "build_custom_contract", "swap_tokens", "to_base_units", "reference_calculator", "resolve", "extract",
  "simulate_transaction", "simulation_result", "execution_status", "execution_transactions",
] as const;
/** Legacy direct-proposal tool: still registered for MCP/CLI clients, never offered in reviewed chat workflows. */
export const LEGACY_TOOLS = ["propose_transaction"] as const;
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
const BUILD_TOOLS = new Set(["build_txn", "build_smart_txn", "swap_tokens"]);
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
    resolveArgs: (args, scope, toolName) => base.resolveArgs(
      mapStrings(args, (s) => host.walletAddress ? s.replaceAll("<ConnectedWallet>", host.walletAddress) : s) as typeof args,
      scope,
      toolName,
    ),
    async maskOutput(text, scope) {
      const masked = await base.maskOutput(text, scope);
      if (!host.walletAddress) return masked;
      // Also the bare 40-hex form, as it appears zero-padded in event topics and calldata words.
      const bare = host.walletAddress.replace(/^0x/i, "");
      return masked.replace(new RegExp(`0x${bare}`, "gi"), "<ConnectedWallet>").replace(new RegExp(bare, "gi"), "<ConnectedWallet>");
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

/**
 * What the advanced-mode timeline calls a finished tool call. Contract generation is one tool called over and over
 * while a job runs, so "build_custom_contract completed" ten times says nothing: name the pipeline stage the job
 * reached (retrieve, generate, compile, mapping, static, slither, tests, mutation, coverage) and, when it ends, the
 * outcome. Anything else keeps the plain "<tool> completed/failed".
 */
export function traceLabel(name: string, failed: boolean, result: Record<string, unknown>): string {
  if (CONTRACT_TOOLS.has(name)) {
    const status = String(result['status'] ?? '');
    const stage = typeof result['stage'] === 'string' ? result['stage'] : '';
    if (status === 'generating') return `Contract build: ${stage ? stage.replaceAll('_', ' ') : 'working'}`;
    if (status === 'built') return 'Contract build: finished (compiled, tested, scanned)';
    if (status === 'failed') return `Contract build failed${result['code'] ? `: ${String(result['code']).toLowerCase().replaceAll('_', ' ')}` : ''}`;
    if (status === 'needs_clarification') return 'Contract build: needs an answer from the user';
    if (status === 'needs_fix') return 'Contract build: the request did not pass its checks';
  }
  return `${name} ${failed ? 'failed' : 'completed'}`;
}

/**
 * A thrown error as one readable line for the owner's trace. URLs and anything that looks like a credential are
 * dropped: this reaches the owner's advanced-mode log, never the model.
 */
export function errorReason(error: unknown): string {
  const name = error instanceof Error && error.name ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  const clean = message
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/\b(sk|pk|key|token|bearer)[-_a-z0-9]*\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return `${name}: ${clean}`.slice(0, 500);
}

const HIDDEN_KEYS = /secret|password|private.?key|api.?key|authorization|access.?token|refresh.?token|signature|mnemonic|seed.?phrase/i;
/** 32-byte hex is a key only outside public identifiers (hashes, ids, topics, slots, roots, codeHash). */
const PUBLIC_HEX_KEY = /hash|id$|ids$|topic|slot|root|block|codehash|selector/i;
const MAX_TRACE = 16_000;
const MAX_TRACE_FIELD = 3_000;
/**
 * User-facing trace text: secrets redacted by key, unexplained 32-byte hex redacted, long strings shortened per field
 * so the result stays valid JSON (the timeline can still format it).
 */
export const safeTrace = (value: unknown): string => {
  const clean = (key: string, item: unknown): unknown => {
    if (HIDDEN_KEYS.test(key)) return '[redacted]';
    if (typeof item === 'bigint') return item.toString();
    if (typeof item !== 'string') return item;
    const text = PUBLIC_HEX_KEY.test(key) ? item : item.replace(/\b0x[0-9a-fA-F]{64}\b/g, '[redacted 32-byte value]');
    return text.length > MAX_TRACE_FIELD ? `${text.slice(0, MAX_TRACE_FIELD)}… [${text.length - MAX_TRACE_FIELD} more chars]` : text;
  };
  const cleaned = JSON.stringify(value, clean) ?? String(value);
  return cleaned.length > MAX_TRACE ? `${cleaned.slice(0, MAX_TRACE)}… [truncated]` : cleaned;
};

/** Which outside party each tool contacts and what it learns (shown in the trace; Ethereum Foundation L52/L61). */
export const EXTERNAL_SERVICES: Readonly<Record<string, string>> = {
  read_chain: 'Chain RPC node: the queried addresses, hashes or contract calls',
  get_abi: 'Etherscan API: the contract address only',
  get_sol_code: 'Etherscan API: the contract address only',
  fiat_fetch: 'Exchange-rate API: the two asset symbols only',
  extract: 'The requested web pages: their URLs (no wallet data)',
  swap_tokens: 'Chain RPC node (Uniswap quoter): token pair and amount',
  resolve: 'Local phonebook; ENS names via the chain RPC node',
  lookup_token: 'None (built-in token registry)',
  to_base_units: 'None, or the chain RPC node for on-chain token decimals',
  reference_calculator: 'None (local)',
  build_txn: 'None (local construction)',
  build_smart_txn: 'None (local construction)',
  build_standard_contract: 'Contract build pipeline on this server: the contract spec (type, features, names)',
  build_custom_contract: 'Contract build pipeline on this server: the sanitized contract description',
  simulate_transaction: 'Local simulator fork of the chain RPC node: the unsigned batch',
  simulation_result: 'None (local records)',
  execution_status: 'None (local records)',
  execution_transactions: 'None (local records)',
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
  /** Telemetry sink (tool_call / decision events); architecture-neutral, persisted by core. */
  onTelemetry?(event: Extract<ChatEvent, { type: 'tool_call' | 'decision' }>): void;
  /** Component name used in telemetry (builder for every current architecture). */
  component?: string;
  /** Recent sanitized chat, given to the reviewer as context (never authorization). */
  history?: readonly { role: string; content: string }[];
}): TurnTools {
  const component = opts.component ?? 'builder';
  const { server, observations } = opts;
  let host = { ...opts.host };
  let workflow = opts.workflow ?? opts.workflowFor?.(host);
  const allowed = new Set(opts.allowedTools);
  const contractMode = host.contractMode === true;
  let confirmedUploadedDeployment = false;
  // Smart Contract Mode off: the model cannot design or deploy contracts at all.
  if (!contractMode) for (const name of CONTRACT_TOOLS) allowed.delete(name);
  else if (workflow) allowed.add(DEPLOY_BUILT_CONTRACT);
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
  const clear = () => { queue.length = 0; payload.length = 0; items.length = 0; confirmedUploadedDeployment = false; };
  const dispose = () => {
    disposed = true;
    clear();
    if (attemptId) workflow?.abandon(attemptId);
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
    if (name === DEPLOY_BUILT_CONTRACT && artifact.origin === 'user') confirmedUploadedDeployment = true;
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

      return contractMode && workflow ? [...tools, DEPLOY_BUILT_CONTRACT_TOOL] : tools;
    },
    async callTool(name, args, meta, options) {
      if (!allowed.has(name)) return resultContent({ error: { code: "TOOL_NOT_ALLOWED", message: "This tool is not enabled." } });
      if (disposed) return toolError("CANCELLED", "This invocation has ended; its transaction queue was discarded.");
      if (name === DEPLOY_BUILT_CONTRACT) {
        if (!contractMode || !workflow) return toolError("CONTRACT_MODE_OFF", "Smart Contract Mode is off. Ask the user to turn on Smart Contract Mode and send the request again.");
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
          payload.push(step);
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
          attemptId = workflow.begin({ request: opts.request ?? '', workflow: opts.workflowContext, clarifications: opts.clarifications ?? [], items: structuredClone(items), origins,
            ...(opts.history?.length ? { recentConversation: opts.history.map(({ role, content }) => ({ role, content })) } : {}) });
          review = undefined;
        }
        // Set before awaiting so even simultaneous model calls cannot duplicate a proposal.
        if (name === "propose_transaction") proposalAttempted = true;
        preparationInFlight = true;
      }
      try {
        const content = await server.callTool(name, PREPARE_TOOLS.has(name) ? {
          steps: structuredClone(payload), chainId: host.walletChainId, account: { type: 'eoa', address: host.walletAddress },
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
            origins: workflow.origins(referencesIn({ request: opts.request, clarifications: opts.clarifications, inputs: items.map((item) => item.input), workflow: opts.workflowContext })) };
          const packet = { ...await reviewPacket(snapshot, record, (text) => walletReferences(opts.references, host).maskOutput(text, { userId: host.userId, chatSessionId: host.chatSessionId })),
            // Earlier messages and tool observations, with prior simulation logs summarized.
            builderContext: { ...(opts.builderContext ?? { history: [], conversation: [] }),
              toolCalls: observations.filter((o) => o.tool !== 'execute_txn').map((o) => {
                // The item outcomes above are authoritative. Repeating the full simulation log here
                // can bury the surviving steps and make a single exclusion look like a failed build.
                if (o.tool !== 'simulate_transaction') return { tool: o.tool, args: o.args, result: o.result, failed: o.failed };
                const result = object(o.result);
                return { tool: o.tool, args: o.args, result: {
                  status: result.status, simulationId: result.simulationId,
                  originalOutcomes: result.originalOutcomes, droppedSteps: result.droppedSteps,
                }, failed: o.failed };
              }) } };
          // Only stored pipeline deployment plans are covered by the contract pipeline's checks.
          // Ordinary transfers/calls and mixed batches still require the independent reviewer.
          const pipelineValidated = contractMode && host.executionMode !== 'autopay' && items.length > 0 &&
            items.every((item) => CONTRACT_TOOLS.has(item.tool) || item.tool === DEPLOY_BUILT_CONTRACT);
          if (pipelineValidated) {
            const deploymentAnswer = opts.clarifications?.filter((answer) => answer.question.includes(DEPLOY_QUESTION)).at(-1);
            const confirmation = deploymentAnswer ? classifyDeployAnswer(deploymentAnswer.answer) : null;
            const send = opts.workflowContext?.prepareOnly === false || confirmation === 'yes' ||
              (confirmedUploadedDeployment && payload.length === 1);
            review = confirmation === 'no'
              ? { decision: 'cannot_proceed', mode: 'dry_run', findings: ['Deployment was declined. No wallet ticket was created.'] }
              : { decision: 'approve', mode: send ? 'send' : 'dry_run',
                  findings: ['Using the stored contract pipeline artifact and its validation report; the additional reviewer agent was skipped.'] };
          } else {
            opts.onTrace?.({ kind: 'review', label: `Intent review input (attempt ${rebuilds + 1})`, status: 'success', input: safeTrace(packet) });
            review = await opts.review!(packet);
          }
          opts.onTrace?.({ kind: pipelineValidated ? 'contract_validation' : 'review',
            label: pipelineValidated ? 'Contract pipeline validation; reviewer agent skipped' : `Intent review decision: ${review.decision.replaceAll('_', ' ')}`,
            status: review.decision === 'approve' ? 'success' : review.decision === 'rebuild_required' ? 'warning' : 'failed',
            output: safeTrace({ decision: review.decision, mode: review.mode, findings: review.findings, warnings: review.warnings ?? [],
              comparisons: review.comparisons ?? [], comparisonErrors: review.comparisonErrors ?? [] }) });
          opts.onTelemetry?.({ type: 'decision', component: pipelineValidated ? 'contract_pipeline' : 'reviewer', decision: review.decision,
            detail: JSON.stringify({ mode: review.mode, findings: review.findings.slice(0, 4), attempt: rebuilds + 1, items: items.length }) });
          // Legacy reviewers remain supported, but cannot request clarification or authorize unclear sends.
          if (review.decision === 'needs_builder' || review.decision === 'stop') review = { ...review, decision: 'cannot_proceed' };
          if (review.decision === 'rebuild_required' && packet.executableCount > 0 && record.final.droppedSteps?.length) {
            // A partial simulation is not grounds to rebuild the entire batch. Do not publish
            // either: a genuine construction mismatch in a surviving item still needs correction.
            review = { ...review, decision: 'cannot_proceed', findings: [
              'A construction correction was requested after some steps remained eligible. Nothing was proposed; correct the stated mismatch in a new request.',
              ...review.findings,
            ] };
          }
          if (opts.workflowContext?.prepareOnly) review = { ...review, mode: 'dry_run' };
          if (review.mode === 'unclear') review = { ...review, mode: 'dry_run' };
          if (!opts.workflowContext?.prepareOnly && review.decision === 'approve' && review.mode === 'dry_run'
            && explicitlyRequestsSend(opts.request ?? '')) {
            review = { ...review, mode: 'send' };
            opts.onTelemetry?.({ type: 'decision', component: 'workflow', decision: 'explicit_send_authorized',
              detail: JSON.stringify({ source: 'original_request', simulationId: r.simulationId }) });
          }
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
                // Proposed (builder inputs) vs authorized (reviewed request) vs what will be signed (kept steps), placeholders only.
                opts.onTrace?.({ kind: 'authorization', label: 'Proposed, reviewed and handed to the wallet', status: 'success', output: safeTrace({
                  userRequest: opts.request, clarificationAnswers: opts.clarifications ?? [],
                  modelProposed: items.map(({ position, tool, input }) => ({ position, builder: tool, input })),
                  reviewer: { decision: review.decision, mode: review.mode, warnings: review.warnings ?? [] },
                  toSign: { signer: host.executionMode === 'autopay' ? 'Autopay session wallet (within its limits)' : 'Your connected wallet (you approve each transaction)',
                    transactions: packet.items.filter((item) => item.outcome.status === 'eligible').map(({ position, observed }) => ({ position, ...observed })),
                    excluded: result.droppedSteps },
                }) });
                opts.onTrace?.({ kind: 'ticket', label: host.executionMode === 'autopay' ? 'Reviewed transactions ready for Autopay' : 'Reviewed transactions ready for wallet confirmation', status: 'running', ticketId: result.ticketId });
                opts.onTicket?.(result.ticketId, host.executionMode ?? 'wallet', transactionTitle);
              } catch (error) {
                if (!(error instanceof ReviewWorkflowError)) throw error;
                if (error.code === 'REVIEW_EXPIRED') { workflow.abandon(attemptId); attemptId = undefined; review = undefined; }
                return toolError(error.code, error.message);
              }
            }
          }
          const outcomes = packet.items.map(({ position, observed, outcome }) => ({ position, kind: observed.kind, ...outcome }));
          const policyExplanation = unsupportedOperationExplanation({ outcomes });
          return resultContent({ ...execution, status: 'review_complete', simulationId: r.simulationId, preparationStatus: packet.preparationStatus,
            reviewSource: pipelineValidated ? 'contract_pipeline' : 'intent_reviewer',
            executableCount: packet.executableCount, review, ...(review.decision === 'cannot_proceed' ? { error: { code: 'INTENT_REVIEW_CANNOT_PROCEED' }, message: review.findings.join(' ') } : {}), droppedSteps: record.final.droppedSteps?.map((item) => ({ stepIndex: item.stepIndex, reasonCode: item.reasonCode })) ?? r.droppedSteps ?? [], simulation: r.simulation ?? {},
            outcomes, ...(policyExplanation ? { policyExplanation } : {}),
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
      const callId = randomUUID();
      opts.onTrace?.({ kind: 'tool', label: `${name} called`, status: 'running', input: safeTrace({ arguments: args ?? {}, externalService: EXTERNAL_SERVICES[name] ?? 'Unknown' }) });
      opts.onTelemetry?.({ type: 'tool_call', component, tool: name, phase: 'start', callId, args: safeTrace(args ?? {}) });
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
          if (CONTRACT_TOOLS.has(name)) buildInput = contractBuildInput(buildInput, args);
          const result = await scoped.callTool(name, args, meta, options);
          if (BUILD_TOOLS.has(name) && callId) cachedByCallId.set(callId, result);
          return result;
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
        if (workflow && !failed && !BUILD_TOOLS.has(name) && !CONTRACT_TOOLS.has(name) && name !== DEPLOY_BUILT_CONTRACT && !PREPARE_TOOLS.has(name)) {
          const inputRefs = referencesIn(args);
          // Only fields populated by trusted reference producers qualify. Arbitrary web/ABI text must not
          // plant origin records merely by containing strings that look like future placeholders.
          const data = object(r.data);
          const generated = name === 'resolve' && r.status === 'SUCCESS' ? [r.placeholder]
            : name === 'reference_calculator' || name === 'to_base_units' ? [r.reference]
            : name === 'read_chain' && r.operation === 'account_read' ? [object(data.balance).raw]
            : name === 'read_chain' && r.operation === 'transaction_read' ? [object(data.transaction).value,
              ...(Array.isArray(object(data.receipt).tokenTransfers) ? (object(data.receipt).tokenTransfers as unknown[]).map((t) => object(t).amount) : [])]
            : name === 'read_chain' && r.operation === 'contract_read' ? referencesIn(data.result)
            : name === 'read_chain' && r.operation === 'event_logs' && Array.isArray(data.logs) ? (data.logs as unknown[]).map((l) => object(l).amount)
            : name === 'read_chain' && r.operation === 'storage_read' ? [data.raw_value, object(data.proof).balance] : [];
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
        opts.onTrace?.({ kind: 'tool', label: traceLabel(name, failed, r), status: failed ? 'failed' : 'success', output: safeTrace(result) });
        const code = object(r.error).code ?? r.reasonCode ?? (failed ? r.status : undefined);
        opts.onTelemetry?.({ type: 'tool_call', component, tool: name, phase: 'end', callId, status: failed ? 'failed' : 'success',
          ...(typeof code === 'string' ? { code } : {}), result: safeTrace(result), ms: Date.now() - started });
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
          if (attemptId) workflow?.abandon(attemptId);
        }
        flowLog("minimal-wallet", host, "tool.error", { tool: name, ...errorFields(error), ms: Date.now() - started });
        opts.onTelemetry?.({ type: 'tool_call', component, tool: name, phase: 'end', callId, status: 'failed',
          code: error instanceof ReviewWorkflowError ? error.code : 'TOOL_TRANSPORT_FAILED', ms: Date.now() - started });
        // Do not expose transport exceptions (potentially URLs/credentials) to the model or chat transcript.
        const result = error instanceof ReviewWorkflowError ? { error: { code: error.code, message: error.message } }
          : { error: { code: 'TOOL_TRANSPORT_FAILED' } };
        observations.push({ tool: name, failed: true, result });
        // Without this the timeline left the "<tool> called" row running for ever and said nothing about why the turn
        // stopped. The model still gets only the opaque code; the owner's own trace gets the real reason.
        opts.onTrace?.({ kind: 'tool', label: `${name} failed`, status: 'failed',
          output: safeTrace({ ...result, reason: errorReason(error) }) });
        opts.onEnd(true);
        if (error instanceof ReviewWorkflowError) return resultContent(result);
        throw error;
      }
    },
  };
}
