import { Agent, user, assistant, type AgentInputItem, type MCPServer, type Usage } from "@openai/agents";
import { ModelKeyError, modelNameFor, modelSettingsFor, runForHost } from "../adapters/runner-pool.js";
import { z } from "zod";
import { randomUUID } from 'node:crypto';
import type { ChatHost, ChatTurnOptions, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import type { ChatMessage, Clarification } from "../ports/state-store.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import { errorReason, object, PREPARE_TOOLS, safeTrace, turnTools, type Observation } from "./tools.js";
import { agentDebugInput, agentDebugOutput, errorFields, flowLog } from "../flow-log.js";
import type { WorkflowContext, TransactionWorkflow } from '../../../../core/src/transactions/intent-review.js';
import { createIntentReviewer } from './reviewer.js';
import { DEPLOY_QUESTION } from './deploy-answer.js';
import { unsupportedOperationExplanation } from './preparation-message.js';
import { riskSummaryLines, type RiskReport } from '../../../../core/src/contracts/risk.js';

export interface WalletInput {
  request: string;
  history: ChatMessage[];
  clarifications: Clarification[];
  host: ChatHost;
  options: ChatTurnOptions;
  /** Logical agent_runs task, retained when clarification spans chat turns. */
  taskId?: string;
  tokenAllowance?: number;
  onTokensUsed?(tokens: number): void;
  workflow?: WorkflowContext;
  /** Only the active subtask's model/tool history, masked by the reference gate. */
  conversation?: AgentInputItem[];
}
export interface WalletResult {
  status: "completed" | "failed" | "waiting" | "cancelled"; text: string;
  conversation?: AgentInputItem[];
  workflowOutcome?: 'done' | 'blocked';
  pendingTasks?: { id: string; task: string; dependsOn: string[]; completionCriteria: string }[];
  /** Short chat title suggested by the model; sanitized text that may contain placeholders. */
  title?: string;
  /** A "deploy this contract?" question: does not count against the clarification limit. */
  deployQuestion?: boolean;
}
/** Shown to the user as the question; also how a resumed run recognises that the deploy question was already asked. */
export { DEPLOY_QUESTION } from './deploy-answer.js';

const CONTRACT_BUILDERS = ["build_standard_contract", "build_custom_contract", "deploy_built_contract"];

/**
 * What the dry run actually established, worded so it can never contradict the test results: the simulation and the
 * reviewer check that the deployment creates the requested contract TYPE and FEATURES (by name), not its behaviour.
 */
export function dryRunHeadline(observations: Observation[]): string {
  const built = observations.filter((o) => !o.failed && CONTRACT_BUILDERS.includes(o.tool) && object(o.result).status === "queued").at(-1);
  const risk = object(object(built?.result).risk);
  const problems = (Array.isArray(risk.failedTests) && risk.failedTests.length > 0) || (Array.isArray(risk.securityFindings) && risk.securityFindings.length > 0);
  const pipelineValidated = observations.some((o) => o.tool === 'simulate_transaction' && object(o.result).reviewSource === 'contract_pipeline');
  return (pipelineValidated
    ? "The deployment simulation succeeded. The contract pipeline's build and validation report is shown below."
    : "The deployment simulation succeeded and the reviewer confirmed it creates the contract type and features you asked for (checked by name only; behaviour is checked by the tests below).") +
    (problems ? " The automated tests or checks below found problems: read them before deciding." : "");
}

/** The contract queued in this invocation: its test/risk summary and a pointer to the Show code button. */
export function contractSummary(observations: Observation[]): string | null {
  const built = observations.filter((o) => !o.failed && CONTRACT_BUILDERS.includes(o.tool) && object(o.result).status === "queued").at(-1);
  if (!built) return null;
  const r = object(built.result);
  const risk = object(r.risk);
  const kind = r.origin === "user" ? "your own code, security-checked" : r.origin === "rag" ? "custom, AI-generated" : "OpenZeppelin standard";
  // A custom contract's type is just "custom": say it once ("custom, AI-generated"), not "custom (custom, AI-generated)".
  const type = String(r.contractType ?? "").trim();
  const lines = [!type || kind.toLowerCase().startsWith(type.toLowerCase()) ? `Contract: ${kind}.` : `Contract: ${type} (${kind}).`];
  if (r.origin === "rag" && typeof risk.score === "number") {
    // One shared wording (core/src/contracts/risk.ts) so the score, tests and scan never contradict each other.
    lines.push(...riskSummaryLines(risk as unknown as RiskReport));
  } else if (r.origin === "rag") {
    lines.push("Custom AI-generated code. Its test and scan report is under the Show code button; it is unaudited.");
  } else if (r.origin === "user") {
    lines.push("Your own code: it was compiled and security-checked before this step (see the results above); it is unaudited.");
  } else {
    lines.push("Built from audited OpenZeppelin templates; the simulation checked the deployed contract's type, owner and features.");
  }
  lines.push("You can view the full code (and which tests passed or failed) with the Show code button in the chat header.");
  return lines.join("\n");
}
export interface WalletAgent { execute(input: WalletInput): Promise<WalletResult> }
const Reply = z.object({
  kind: z.enum(["answer", "result", "proposal", "simulation", "question", "failure"]),
  text: z.string().trim().min(1),
  // Accepted for older responses, but prose labels are not execution evidence.
  evidence: z.array(z.string()).optional(),
  workflowOutcome: z.enum(['done', 'blocked']).optional(),
  pendingTasks: z.array(z.object({ id: z.string(), task: z.string(), dependsOn: z.array(z.string()), completionCriteria: z.string() }).strict()).optional(),
  title: z.string().trim().min(1).max(120).optional(),
}).strict();

export function modelInput(input: WalletInput): AgentInputItem[] {
  const { host } = input;
  const context = {
    connectedWallet: host.walletAddress ? "<ConnectedWallet>" : null,
    connectedChainId: host.walletChainId ?? null,
    executionMode: host.executionMode ?? 'wallet',
    allowedChains: host.allowedChains ?? [],
    smartContractMode: host.contractMode === true,
    // Sanitized description of a contract the user analyzed/uploaded (never code); only in Smart Contract Mode.
    contractContext: host.contractMode === true && host.contractContext ? host.contractContext : null,
  };
  const workflow = input.workflow ? `\n\nWORKFLOW CONTEXT (guidance, original request remains authoritative):\n${JSON.stringify(input.workflow)}` : '';
  return [
    ...(input.conversation ?? []),
    ...input.history.map((m) => m.role === "user" ? user(m.content) : assistant(m.content)),
    user(`HOST CONTEXT:\n${JSON.stringify(context)}\n\nORIGINAL REQUEST:\n${input.request}\n\nCLARIFICATION ANSWERS:\n${JSON.stringify(input.clarifications.map(({ question, answer }) => ({ question, answer })))}${workflow}`),
  ];
}

/** Short, readable view of the sanitized request. The SDK receives the full modelInput above. */
export function modelTraceSummary(input: WalletInput): string {
  const attachmentMarker = '\n\nUntrusted attachment evidence (JSON):';
  const attachmentAt = input.request.indexOf(attachmentMarker);
  const request = (attachmentAt < 0 ? input.request : input.request.slice(0, attachmentAt))
    .replace(/^User request:\s*\n/i, '').trim();
  const visible = request.length > 1200 ? `${request.slice(0, 1199)}…` : request;
  const lines = [`Request:\n${visible.split(/\r?\n/).map((line) => `  ${line}`).join('\n')}`];
  const chainId = input.host.walletChainId;
  if (chainId !== undefined) {
    const chainName = input.host.allowedChains?.find((chain) => chain.chainId === chainId)?.name;
    lines.push(`Chain: ${chainName ? `${chainName} (${chainId})` : chainId}`);
  }
  if (input.history.length) lines.push(`Previous messages: ${input.history.length}`);
  if (input.clarifications.length) lines.push(`Clarification answers: ${input.clarifications.length}`);
  if (attachmentAt >= 0) lines.push('Attachment evidence: included');
  return lines.join('\n');
}

/** Transaction claims come from observed tool receipts, including if final model formatting fails. */
export function receiptResult(observations: Observation[], clarifications: readonly { question: string }[] = []): WalletResult | null {
  const prepared = observations.filter((o) => PREPARE_TOOLS.has(o.tool));
  if (!prepared.length) return null;
  const proposal = prepared.find((o) => ["propose_transaction", 'execute_txn'].includes(o.tool) && object(o.result).status === "awaiting_signature");
  const latest = proposal ?? prepared.at(-1)!;
  const r = object(latest.result);
  const pipelineValidated = observations.some((o) => o.tool === 'simulate_transaction' && object(o.result).reviewSource === 'contract_pipeline');
  const swapTerms = Array.isArray(r.swapSlippageBps) && r.swapSlippageBps.length ? `\nSwap slippage limit: ${r.swapSlippageBps.map((bps) => `${Number(bps) / 100}% (${bps} bps)`).join(', ')}. The quoted minimum output is enforced on-chain.` : '';
  const warnings = Array.isArray(object(r.review).warnings) ? '\n' + (object(r.review).warnings as string[]).join('\n') : '';
  const simulation = object(r.simulation);
  const original = Array.isArray(r.originalOutcomes) ? r.originalOutcomes : undefined; // all pass + fail
  const steps = (original ?? (Array.isArray(simulation.steps) ? simulation.steps : [])).map(object);
  const lines: string[] = []; // per step message
  const continuing: number[] = []; // successfull steps
  for (const step of steps) {
    const index = original ? step.step : step.stepIndex;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 1) continue;
    const eligible = step.status === "success" && (!original || typeof step.executableStep === "number");
    if (eligible) continuing.push(index);
    const outcome = step.status === "success" ? (eligible ? "passed" : "passed, excluded from wallet review")
      : step.status === "not_run" ? "not simulated" : "failed";
    lines.push(`Step ${index}: ${outcome}${typeof step.reasonCode === "string" ? ` (${step.reasonCode.replaceAll("_", " ")})` : ""}`);
  }
  if (continuing.length) {
    const label = continuing.length === 1 ? "step" : "steps";
    lines.push(`Continuing with ${label} ${continuing.join(", ")} for wallet confirmation.`);
  }
  if (simulation.balanceChangesExplained === false) lines.push("Review warning: the simulation could not verify all balance changes.");
  const outcomeText = lines.length ? `\n${lines.join("\n")}` : "";
  const dropped = Array.isArray(r.droppedSteps) && r.droppedSteps.length
    ? '\n' + r.droppedSteps.map((item) => { const step = object(item); return `Excluded transaction ${String(step.stepIndex)}: ${step.reasonCode === 'unsupported_operation' ? 'this transaction type is disabled in your wallet policy' : String(step.reasonCode ?? 'not eligible').replaceAll('_', ' ')}.`; }).join('\n') : "";
  if (!latest.failed && ["propose_transaction", 'execute_txn'].includes(latest.tool) && typeof r.ticketId === "string" && r.ticketId) {
    if (latest.tool === 'execute_txn') return { status: 'completed', text: `${pipelineValidated ? 'Contract pipeline checks and deployment simulation passed.' : 'Transaction checks and intent review passed.'} Follow the transaction panel for wallet confirmations and live execution status.\nTicket: ${r.ticketId}${dropped}${outcomeText}${warnings}${swapTerms}` };
    return { status: "completed", text: `Transaction proposal ready for review in Activity. Approve and sign in your wallet; nothing has been sent.\nTicket: ${r.ticketId}${dropped}${outcomeText}${warnings}${swapTerms}` };
  }
  if (r.status === 'review_complete') {
    const review = object(r.review);
    const findings = [...(Array.isArray(review.findings) ? review.findings : []), ...(Array.isArray(review.warnings) ? review.warnings : [])].join('\n');
    if (review.decision === 'rebuild_required' || review.decision === 'needs_builder') return null;
    if (review.decision === 'stop' || review.decision === 'cannot_proceed') return { status: 'failed', text: findings || 'The request does not satisfy your stated conditions. Nothing was proposed.' };
    if (review.decision === 'approve' && review.mode === 'dry_run') {
      const contract = contractSummary(observations);
      // A contract that passed its dry run: what it is, where the code is, then ask (once) whether to deploy it.
      if (contract && Number(r.executableCount) > 0 && !clarifications.some((c) => c.question.includes(DEPLOY_QUESTION))) {
        return { status: 'waiting', deployQuestion: true, text: `${dryRunHeadline(observations)} Nothing has been deployed yet.\n${contract}${r.maximumGasCostWei ? `\nMaximum simulated gas cost: ${String(r.maximumGasCostWei)} wei.` : ''}\n\n${DEPLOY_QUESTION}` };
      }
      return { status: 'completed', text: `Dry-run preparation and intent review completed. Nothing was proposed or sent.\nOutcome: ${String(r.preparationStatus)}${r.reasonCode ? ` (${String(r.reasonCode)})` : ''}. Eligible transactions: ${Number(r.executableCount)}.\nSimulation: ${String(r.simulationId)}${r.maximumGasCostWei ? `\nMaximum simulated gas cost: ${String(r.maximumGasCostWei)} wei.` : ''}${dropped}${findings ? `\n${findings}` : ''}${swapTerms}` };
    }
    if (review.decision === 'approve') return {
      status: 'failed', text: Number(r.executableCount) > 0
        ? 'Intent review passed, but no execution ticket was created. Nothing was sent.'
        : unsupportedOperationExplanation(r) ?? `No transactions are eligible for execution (${String(r.reasonCode ?? r.preparationStatus)}). Nothing was proposed.${dropped}`
    };
  }
  if (!latest.failed && latest.tool === "propose_transaction" && r.status === "simulation_passed" && typeof r.simulationId === "string") {
    const headline = Array.isArray(r.originalOutcomes) ? "Dry run completed with excluded steps." : "Dry run passed.";
    return { status: "completed", text: `${headline} Nothing was proposed or sent.\nSimulation: ${r.simulationId}\n${JSON.stringify(r.originalOutcomes ?? r.simulation ?? {})}` };
  }
  const reason = object(r.error).code ?? r.reasonCode ?? r.errorCode ?? r.status ?? "UNKNOWN_OUTCOME";
  const policyExplanation = unsupportedOperationExplanation(r);
  if (policyExplanation) return { status: 'failed', text: policyExplanation };
  if (reason === "delegated_replay_effects_unverified") {
    const step = typeof r.stepIndex === "number" ? `Step ${r.stepIndex}` : "The delegated transfer";
    return {
      status: "failed",
      text: `${step} simulated successfully, but replay could not verify the delegated recipient or fork isolation. No transactions are ready for wallet review.`,
    };
  }
  const detail = typeof r.message === "string" ? ` ${r.message}` : "";
  if (typeof r.simulationId === "string" && Array.isArray(r.originalOutcomes)) {
    return { status: "failed", text: `Dry run completed without an eligible batch (${String(reason)}).\nSimulation: ${r.simulationId}\n${JSON.stringify(r.originalOutcomes)}` };
  }
  return { status: "failed", text: `Transaction preparation stopped (${String(reason)}).${detail} Check Activity before submitting another proposal.` };
}

/** True when the text is the required Reply envelope (optionally inside one JSON fence). */
export function parsesAsReply(text: string): boolean {
  try {
    Reply.parse(JSON.parse(text.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "")));
    return true;
  } catch {
    return false;
  }
}

/**
 * A turn that called no tool at all changed nothing, so a reply that merely missed the JSON envelope (typically a
 * plain-language answer to a question about a contract or a balance) can be asked for again instead of being reported
 * to the user as a failure. Prose is never accepted as a result: only the re-asked envelope is.
 */
export function needsEnvelopeRepair(text: string, observations: Observation[]): boolean {
  return observations.length === 0 && text.trim().length > 0 && !parsesAsReply(text);
}

export const REPAIR_INSTRUCTION = 'Your last message was not in the required format, so the user never saw it. Send that same answer again as ONE JSON object and nothing else: {"kind":"answer","text":"<your answer>"}. Call no tools.';

export function interpretReply(text: string, observations: Observation[], clarifications: readonly { question: string }[] = []): WalletResult {
  const receipt = receiptResult(observations, clarifications);
  // The "deploy this contract?" question is returned exactly as built: its text is how a resumed run recognises it.
  if (receipt?.deployQuestion) return receipt;
  let parsed: z.infer<typeof Reply>;
  try {
    // Accept a single JSON fence, but never arbitrary prose as successful execution.
    const clean = text.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
    parsed = Reply.parse(JSON.parse(clean));
  } catch (err) {
    const preview = text.length > 300 ? `${text.slice(0, 300)}…` : text;
    process.stderr.write(`[agent] interpretReply FAILED — model output not valid Reply JSON\n  error: ${err instanceof Error ? err.message : String(err)}\n  output (${text.length} chars): ${preview}\n`);
    return receipt ?? { status: "failed", text: "The model returned an invalid response. Please try again." };
  }
  if (receipt) {
    const published = observations.some((o) => !o.failed && ['propose_transaction', 'execute_txn'].includes(o.tool)
      && object(o.result).status === 'awaiting_signature' && typeof object(o.result).ticketId === 'string' && object(o.result).ticketId);
    // A completed preparation cannot become a clarification/retry through model text,
    // and a denied preparation cannot become successful. Receipts own the status;
    // a compatible model response owns only the user-facing wording.
    const compatible = receipt.status === 'failed' ? parsed.kind === 'failure'
      : ['answer', 'result'].includes(parsed.kind) || (parsed.kind === 'proposal' && published)
      || (parsed.kind === 'simulation' && !published);
    if (!compatible) return receipt;
    return { ...receipt, text: parsed.text, ...(parsed.pendingTasks ? { pendingTasks: parsed.pendingTasks } : {}) };
  }
  const successful = new Set(observations.filter((o) => !o.failed).map((o) => o.tool));
  if ((parsed.kind === 'result' && !successful.size) || ['proposal', 'simulation'].includes(parsed.kind)) {
    return { status: "failed", text: "The response was not supported by successful tool results." };
  }
  return {
    status: parsed.kind === "question" ? "waiting" : parsed.kind === "failure" ? "failed" : "completed",
    text: parsed.text,
    ...(parsed.workflowOutcome ? { workflowOutcome: parsed.workflowOutcome } : {}),
    ...(parsed.pendingTasks ? { pendingTasks: parsed.pendingTasks } : {}),
    ...(parsed.title ? { title: parsed.title } : {}),
  };
}

// Injectable only for offline SDK/runtime tests; production always calls SDK run().
export type Invoke = (agent: Agent, input: AgentInputItem[], options: {
  maxTurns: number; signal: AbortSignal; context: ChatHost;
}) => Promise<{ finalOutput?: string; history?: AgentInputItem[] }>;

export function createWalletAgent(opts: {
  model: string; maxTurns: number; maxTokensPerTurn?: number; server: MCPServer; references: ReferenceGate; allowedTools: readonly string[]; invoke?: Invoke;
  workflowFor?(input: WalletInput): TransactionWorkflow;
  reviewInvoke?: Invoke;
}): WalletAgent {
  return {
    async execute(input) {
      const started = Date.now();
      const debugScope = {
        turnId: input.host.turnId, chatSessionId: input.host.chatSessionId,
        taskId: input.taskId, subtaskId: input.workflow?.activeSubtask.id, invocationId: randomUUID()
      };
      const observations: Observation[] = [];
      const { signal: callerSignal, onEvent } = input.options;
      // Own controller so the token budget can stop the run; caller cancellation still propagates.
      const controller = new AbortController();
      const signal = controller.signal;
      const cancel = () => controller.abort();
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener("abort", cancel, { once: true });
      // Tools in call order, failed ones marked with "!", e.g. "resolve,propose_transaction!".
      const toolNames = () => observations.map((o) => o.tool + (o.failed ? "!" : "")).join(",") || "none";
      let usage: Usage | undefined;
      let reviewTokens = 0;
      let overBudget = false;
      const budget = Math.min(opts.maxTokensPerTurn ?? Infinity, input.tokenAllowance ?? Infinity);
      const maxTurns = opts.maxTurns * (opts.workflowFor ? 4 : 1);
      const usageFields = () => ({
        requests: usage?.requests ?? 0, inTokens: usage?.inputTokens ?? 0,
        outTokens: usage?.outputTokens ?? 0, reviewTokens, totalTokens: (usage?.totalTokens ?? 0) + reviewTokens,
      });
      const track = (ctx: { usage: Usage }) => {
        usage = ctx.usage;
        if (!overBudget && usage.totalTokens + reviewTokens > budget) {
          overBudget = true;
          flowLog("minimal-wallet", input.host, "budget.exceeded", { ...usageFields(), limit: budget });
          controller.abort();
        }
      };
      let ticketTitle: string | undefined;
      const review = createIntentReviewer({
        model: opts.model, references: opts.references, invoke: opts.reviewInvoke,
        accountTokens: (delta) => { reviewTokens += delta; if (usage) track({ usage }); else if (reviewTokens > budget) { overBudget = true; controller.abort(); } },
        onUsage: (u) => onEvent({ type: 'model_usage', component: 'reviewer', model: modelNameFor(input.host, opts.model), ...u }),
      });
      const server = turnTools({
        ...opts, host: input.host, observations, signal,
        workflowFor: opts.workflowFor ? (host) => opts.workflowFor!({ ...input, host }) : undefined, request: input.request, clarifications: input.clarifications, workflowContext: input.workflow,
        builderContext: { history: input.history.map((m) => ({ role: m.role, content: m.content })), conversation: input.conversation ?? [] },
        review: (packet) => { onEvent({ type: 'reviewing' }); return review(packet, input.host, signal); },
        onSimulation: (simulationId) => onEvent({ type: 'simulation_ready', simulationId }),
        onTicket: (ticketId, executionMode, title) => {
          if (title) ticketTitle = title;
          onEvent({ type: 'ticket_ready', ticketId, executionMode, ...(title ? { title } : {}) });
        },
        onStart: () => onEvent({ type: "step", index: 0, total: 1, state: "started" }),
        onEnd: (failed) => onEvent({ type: "step", index: 0, total: 1, state: failed ? "failed" : "succeeded" }),
        onTrace: (details) => onEvent({ type: 'trace', details }),
        onTelemetry: (event) => onEvent(event),
        history: input.history,
      });
      const modelSettings = modelSettingsFor(input.host);
      const agent = new Agent({ // stoping the tool call here
        name: "Wallet", model: modelNameFor(input.host, opts.model), ...(modelSettings ? { modelSettings } : {}), instructions: input.workflow ? SYSTEM_PROMPT
          .replace('Complete the original sanitized request', 'Complete the active subtask of the original sanitized request')
          .replace('rebuild the original request using all saved answers', 'rebuild only the active subtask using all saved answers') + WORKFLOW_INSTRUCTIONS : SYSTEM_PROMPT, mcpServers: [server],
        toolUseBehavior: { stopAtToolNames: ["propose_transaction"] }, // specific stop
      });
      // Usage is only observable between model calls (tool boundaries and the final answer).
      agent.on("agent_tool_start", track);
      agent.on("agent_tool_end", track);
      agent.on("agent_end", track);
      const budgetResult = () => ({
        status: "failed" as const,
        text: `Stopped: this request used ${(usage?.totalTokens ?? 0) + reviewTokens} tokens, over the per-turn limit of ${budget}. Check Activity before retrying any transaction.`,
      });
      const modelItems = modelInput(input);
      const stageLabel = input.workflow ? ` (${input.workflow.activeSubtask.id})` : '';
      // Exactly what the builder model receives besides its fixed instructions: placeholders only.
      onEvent({
        type: 'trace', details: {
          kind: 'model', label: `Builder input${stageLabel}`, status: 'success',
          input: safeTrace({
            summary: modelTraceSummary(input), messages: modelItems.map((item) => {
              const m = item as { role?: string; content?: unknown; type?: string };
              return { role: m.role ?? m.type ?? 'item', content: typeof m.content === 'string' ? m.content : m.content ?? null };
            })
          })
        }
      });
      try {
        flowLog("minimal-wallet", input.host, "model.start", { model: String(agent.model), history: input.history.length, clarifications: input.clarifications.length, maxTurns });
        const invoke: Invoke = opts.invoke ?? (async (a, i, o) => runForHost(a, i, o)); // the user's own model key when saved
        agentDebugInput('executor', debugScope, input);
        const result = await invoke(agent, modelItems, { maxTurns, signal, context: input.host });
        agentDebugOutput('executor', debugScope, result.finalOutput ?? '');
        if (overBudget) return receiptResult(observations, input.clarifications) ?? budgetResult();
        if (signal.aborted) return { status: "cancelled", text: "Stopped. Check Activity before retrying any transaction." };
        onEvent({ type: "answering" });
        let finalOutput = result.finalOutput ?? "";
        let history = result.history;
        // Nothing was built or sent this turn and the format was wrong: ask once for the same answer in the envelope.
        if (needsEnvelopeRepair(finalOutput, observations)) {
          flowLog("minimal-wallet", input.host, "model.repair", { chars: finalOutput.length });
          try {
            const repaired = await invoke(agent, [...(history ?? modelItems), user(REPAIR_INSTRUCTION)], { maxTurns: 1, signal, context: input.host });
            if (parsesAsReply(repaired.finalOutput ?? "")) {
              finalOutput = repaired.finalOutput ?? "";
              history = repaired.history ?? history;
            }
          } catch (err) {
            flowLog("minimal-wallet", input.host, "model.repair_failed", { ...errorFields(err) });
          }
        }
        const interpreted = interpretReply(finalOutput, observations, input.clarifications);
        // A transaction turn ends on its receipt, so its ticket label doubles as the chat title.
        const title = interpreted.title ?? ticketTitle;
        const reply: WalletResult = title ? { ...interpreted, title } : interpreted;
        // Tool receipts stay authoritative for execution; a structured final answer may revise only future scope.
        if (input.workflow) {
          try {
            const structured = Reply.parse(JSON.parse(finalOutput.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')));
            if (structured.pendingTasks) reply.pendingTasks = structured.pendingTasks;
          } catch { /* receipt handling still recovers committed tool work */ }
        }
        onEvent({
          type: 'trace', details: {
            kind: 'model', label: `Builder output${stageLabel}`, status: reply.status === 'failed' ? 'failed' : 'success',
            output: safeTrace({ modelReply: finalOutput, hostOutcome: { status: reply.status, text: reply.text, ...(reply.workflowOutcome ? { workflowOutcome: reply.workflowOutcome } : {}) } })
          }
        });
        flowLog("minimal-wallet", input.host, "model.end", { status: reply.status, toolCalls: observations.length, tools: toolNames(), ...usageFields(), ms: Date.now() - started });
        return { ...reply, ...(history ? { conversation: history } : {}) };
      } catch (error) {
        // The owner's advanced-mode trace gets the real reason; the chat reply below still says only the generic line.
        onEvent({
          type: 'trace', details: {
            kind: 'model', label: `Builder stopped${stageLabel}`, status: 'failed',
            output: safeTrace({
              message: overBudget ? 'The token budget was exhausted.' : 'The model could not finish this request.', reason: errorReason(error),
              toolCalls: observations.length, tools: toolNames()
            })
          }
        });
        const detail = error instanceof Error ? error.message.replace(/\s+/g, " ").slice(0, 200) : undefined;
        flowLog("minimal-wallet", input.host, "model.error", { ...errorFields(error), detail, toolCalls: observations.length, tools: toolNames(), ...usageFields(), ms: Date.now() - started });
        if (overBudget) return receiptResult(observations, input.clarifications) ?? budgetResult();
        if (signal.aborted) return { status: "cancelled", text: "Stopped. Check Activity before retrying any transaction." };
        // Never automatically repeat a run after tools might have acted.
        if (error instanceof ModelKeyError) return receiptResult(observations, input.clarifications) ?? { status: "failed", text: error.message };
        return receiptResult(observations, input.clarifications) ?? { status: "failed", text: "The agent could not finish this request. Check the model configuration and try again." };
      } finally {
        if (usage) onEvent({ type: 'model_usage', component: 'builder', model: String(agent.model), inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, requests: usage.requests });
        if (overBudget) onEvent({ type: 'decision', component: 'builder', decision: 'budget_exceeded', detail: JSON.stringify({ limit: budget }) });
        input.onTokensUsed?.((usage?.totalTokens ?? 0) + reviewTokens);
        server.dispose();
        callerSignal.removeEventListener("abort", cancel);
      }
    },
  };
}

const WORKFLOW_INSTRUCTIONS = `
This invocation works on workflow.activeSubtask, with the original request as authority. The organized plan is guidance, not a tool script. Complete the active scope only; do not replay completed/published work or prematurely execute pending subtasks. Read completed outcomes and global conditions before acting. Dependency hints alone do not prove prerequisites succeeded. If an essential prerequisite failed, report workflowOutcome: "blocked" and the reason; unrelated authorized work may continue.
Keep exact placeholders and follow supplied reference origins. Simulation quotes are estimates, never actual proceeds. completed[].verifiedProceeds are host-verified amounts actually received (base-unit placeholders with token and decimals): when the user asked to spend the proceeds of an earlier step, use that amountRef directly in build_smart_txn atomic-unit parameters (or convert to a decimal with reference_calculator for build_txn/swap_tokens). Only if no verified proceeds exist, ask the user for the amount; never substitute a quote. completed[].builderReport is unverified prose, not evidence. Apply global limits to the whole original request, not afresh per subtask. Do not promise atomic all-or-none execution across separate tickets.
The construction queue is fresh for each invocation, including clarification resumption. Rebuild only the active scope before simulating. For prepareOnly, build the entire buildable sequence in order and call simulate_transaction once; no signing.
When clarification is needed, ask it for this active subtask. Preserve earlier completed work. You may optionally return pendingTasks to revise only unstarted plan items when required by the original intent; retain every pending objective and its stable ID, update dependencies and explain the change. Never revise a published or completed item. Use at most three revisions. Return workflowOutcome: "done" or "blocked" in your final JSON when applicable.
workflowOutcome is a separate JSON field, never a prefix inside the user-facing text. Explain blocked prerequisites in plain language and keep the control field out of the reply text.
`;
