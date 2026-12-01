import { Agent, run, user, assistant, type AgentInputItem, type MCPServer, type Usage } from "@openai/agents";
import { z } from "zod";
import type { ChatHost, ChatTurnOptions, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import type { ChatMessage, Clarification } from "../ports/state-store.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import { object, PREPARE_TOOLS, turnTools, type Observation } from "./tools.js";
import { errorFields, flowLog } from "../flow-log.js";
import type { TransactionWorkflow } from '../../../../core/src/transactions/intent-review.js';
import { createIntentReviewer } from './reviewer.js';
import { riskSummaryLines, type RiskReport } from '../../../../core/src/contracts/risk.js';

export interface WalletInput {
  request: string;
  history: ChatMessage[];
  clarifications: Clarification[];
  host: ChatHost;
  options: ChatTurnOptions;
  /** Logical agent_runs task, retained when clarification spans chat turns. */
  taskId?: string;
}
export interface WalletResult {
  status: "completed" | "failed" | "waiting" | "cancelled"; text: string;
  /** A "deploy this contract?" question: does not count against the clarification limit. */
  deployQuestion?: boolean;
}

/** Shown to the user as the question; also how a resumed run recognises that the deploy question was already asked. */
export const DEPLOY_QUESTION = "Do you want to deploy this contract now? Reply yes to send it for your approval in Activity, or no to stop here.";

const CONTRACT_BUILDERS = ["build_standard_contract", "build_custom_contract", "deploy_built_contract"];

/**
 * What the dry run actually established, worded so it can never contradict the test results: the simulation and the
 * reviewer check that the deployment creates the requested contract TYPE and FEATURES (by name), not its behaviour.
 */
export function dryRunHeadline(observations: Observation[]): string {
  const built = observations.filter((o) => !o.failed && CONTRACT_BUILDERS.includes(o.tool) && object(o.result).status === "queued").at(-1);
  const risk = object(object(built?.result).risk);
  const problems = (Array.isArray(risk.failedTests) && risk.failedTests.length > 0) || (Array.isArray(risk.securityFindings) && risk.securityFindings.length > 0);
  return "The deployment simulation succeeded and the reviewer confirmed it creates the contract type and features you asked for (checked by name only; behaviour is checked by the tests below)." +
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
  evidence: z.array(z.string()),
}).strict();

export function modelInput(input: WalletInput): AgentInputItem[] {
  const { host } = input;
  const context = {
    connectedWallet: host.walletAddress ? "<ConnectedWallet>" : null,
    connectedChainId: host.walletChainId ?? null,
    allowedChains: host.allowedChains ?? [],
    smartContractMode: host.contractMode === true,
    // Sanitized description of a contract the user analyzed/uploaded (never code); only in Smart Contract Mode.
    contractContext: host.contractMode === true && host.contractContext ? host.contractContext : null,
  };
  return [
    ...input.history.map((m) => m.role === "user" ? user(m.content) : assistant(m.content)),
    user(`HOST CONTEXT:\n${JSON.stringify(context)}\n\nORIGINAL REQUEST:\n${input.request}\n\nCLARIFICATION ANSWERS:\n${JSON.stringify(input.clarifications.map(({ question, answer }) => ({ question, answer })))}`),
  ];
}

/** Transaction claims come from observed tool receipts, including if final model formatting fails. */
export function receiptResult(observations: Observation[], clarifications: readonly { question: string }[] = []): WalletResult | null {
  const prepared = observations.filter((o) => PREPARE_TOOLS.has(o.tool));
  if (!prepared.length) return null;
  const proposal = prepared.find((o) => ["propose_transaction", 'execute_txn'].includes(o.tool) && object(o.result).status === "awaiting_signature");
  const latest = proposal ?? prepared.at(-1)!;
  const r = object(latest.result);
  const warnings = Array.isArray(object(r.review).warnings) ? '\n' + (object(r.review).warnings as string[]).join('\n') : '';
  const dropped = Array.isArray(r.droppedSteps) && r.droppedSteps.length
    ? `\nDropped steps: ${JSON.stringify(r.droppedSteps)}` : "";
  if (!latest.failed && ["propose_transaction", 'execute_txn'].includes(latest.tool) && typeof r.ticketId === "string" && r.ticketId) {
    if (latest.tool === 'execute_txn') return { status: 'completed', text: `Transaction checks and intent review passed. Follow the transaction panel for wallet confirmations and live execution status.\nTicket: ${r.ticketId}${dropped}${warnings}` };
    return { status: "completed", text: `Transaction proposal ready for review in Activity. Approve and sign in your wallet; nothing has been sent.\nTicket: ${r.ticketId}${dropped}${warnings}` };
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
      return { status: 'completed', text: `Dry-run preparation and intent review completed. Nothing was proposed or sent.\nOutcome: ${String(r.preparationStatus)}${r.reasonCode ? ` (${String(r.reasonCode)})` : ''}. Eligible transactions: ${Number(r.executableCount)}.\nSimulation: ${String(r.simulationId)}${r.maximumGasCostWei ? `\nMaximum simulated gas cost: ${String(r.maximumGasCostWei)} wei.` : ''}${dropped}${findings ? `\n${findings}` : ''}` };
    }
    if (review.decision === 'approve') return { status: 'failed', text: Number(r.executableCount) > 0
      ? 'Intent review passed, but no execution ticket was created. Nothing was sent.'
      : `No transactions are eligible for execution (${String(r.reasonCode ?? r.preparationStatus)}). Nothing was proposed.${dropped}` };
  }
  if (!latest.failed && latest.tool === "simulate_transaction" && r.status === "simulation_passed" && typeof r.simulationId === "string") {
    return { status: "completed", text: `Dry run passed. Nothing was proposed or sent.\nSimulation: ${r.simulationId}\n${JSON.stringify(r.simulation ?? {})}${dropped}` };
  }
  const reason = object(r.error).code ?? r.reasonCode ?? r.errorCode ?? r.status ?? "UNKNOWN_OUTCOME";
  const detail = typeof r.message === "string" ? ` ${r.message}` : "";
  return { status: "failed", text: `Transaction preparation stopped (${String(reason)}).${detail} Check Activity before submitting another proposal.` };
}

export function interpretReply(text: string, observations: Observation[], clarifications: readonly { question: string }[] = []): WalletResult {
  const receipt = receiptResult(observations, clarifications);
  if (receipt) return receipt;
  let parsed: z.infer<typeof Reply>;
  try {
    // Accept a single JSON fence, but never arbitrary prose as successful execution.
    const clean = text.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
    parsed = Reply.parse(JSON.parse(clean));
  } catch (err) {
    const preview = text.length > 300 ? `${text.slice(0, 300)}…` : text;
    process.stderr.write(`[agent] interpretReply FAILED — model output not valid Reply JSON\n  error: ${err instanceof Error ? err.message : String(err)}\n  output (${text.length} chars): ${preview}\n`);
    return { status: "failed", text: "The model returned an invalid response. Please try again." };
  }
  const successful = new Set(observations.filter((o) => !o.failed).map((o) => o.tool));
  const called = new Set(observations.map((o) => o.tool));
  if (parsed.evidence.some((t) => !called.has(t)) ||
    (parsed.kind === "result" && (!parsed.evidence.length || parsed.evidence.some((t) => !successful.has(t)))) ||
    ["proposal", "simulation"].includes(parsed.kind) ||
    (parsed.kind === "answer" && observations.length > 0)) {
    return { status: "failed", text: "The response was not supported by successful tool results." };
  }
  return {
    status: parsed.kind === "question" ? "waiting" : parsed.kind === "failure" ? "failed" : "completed",
    text: parsed.text,
  };
}

// Injectable only for offline SDK/runtime tests; production always calls SDK run().
export type Invoke = (agent: Agent, input: AgentInputItem[], options: {
  maxTurns: number; signal: AbortSignal; context: ChatHost;
}) => Promise<{ finalOutput?: string }>;

export function createWalletAgent(opts: {
  model: string; maxTurns: number; maxTokensPerTurn?: number; server: MCPServer; references: ReferenceGate; allowedTools: readonly string[]; invoke?: Invoke;
  workflowFor?(input: WalletInput): TransactionWorkflow;
  reviewInvoke?: Invoke;
}): WalletAgent {
  return {
    async execute(input) {
      const started = Date.now();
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
      const budget = opts.maxTokensPerTurn ?? Infinity;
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
      const review = createIntentReviewer({ model: opts.model, references: opts.references, invoke: opts.reviewInvoke,
        accountTokens: (delta) => { reviewTokens += delta; if (usage) track({ usage }); else if (reviewTokens > budget) { overBudget = true; controller.abort(); } },
      });
      const server = turnTools({
        ...opts, host: input.host, observations, signal,
        workflow: opts.workflowFor?.(input), request: input.request, clarifications: input.clarifications,
        review: (packet) => { onEvent({ type: 'reviewing' }); return review(packet, input.host, signal); },
        onSimulation: (simulationId) => onEvent({ type: 'simulation_ready', simulationId }),
        onTicket: (ticketId) => onEvent({ type: 'ticket_ready', ticketId }),
        onStart: () => onEvent({ type: "step", index: 0, total: 1, state: "started" }),
        onEnd: (failed) => onEvent({ type: "step", index: 0, total: 1, state: failed ? "failed" : "succeeded" }),
      });
      const agent = new Agent({ name: "Wallet", model: opts.model, instructions: SYSTEM_PROMPT, mcpServers: [server] });
      // Usage is only observable between model calls (tool boundaries and the final answer).
      agent.on("agent_tool_start", track);
      agent.on("agent_tool_end", track);
      agent.on("agent_end", track);
      const budgetResult = () => ({
        status: "failed" as const,
        text: `Stopped: this request used ${(usage?.totalTokens ?? 0) + reviewTokens} tokens, over the per-turn limit of ${budget}. Check Activity before retrying any transaction.`,
      });
      onEvent({ type: "planning" });
      onEvent({ type: "planned", steps: 1 });
      try {
        flowLog("minimal-wallet", input.host, "model.start", { model: opts.model, history: input.history.length, clarifications: input.clarifications.length, maxTurns });
        const invoke: Invoke = opts.invoke ?? (async (a, i, o) => run(a, i, o));
        const result = await invoke(agent, modelInput(input), { maxTurns, signal, context: input.host });
        if (overBudget) return receiptResult(observations, input.clarifications) ?? budgetResult();
        if (signal.aborted) return { status: "cancelled", text: "Stopped. Check Activity before retrying any transaction." };
        onEvent({ type: "answering" });
        const reply = interpretReply(result.finalOutput ?? "", observations, input.clarifications);
        flowLog("minimal-wallet", input.host, "model.end", { status: reply.status, toolCalls: observations.length, tools: toolNames(), ...usageFields(), ms: Date.now() - started });
        return reply;
      } catch (error) {
        const detail = error instanceof Error ? error.message.replace(/\s+/g, " ").slice(0, 200) : undefined;
        flowLog("minimal-wallet", input.host, "model.error", { ...errorFields(error), detail, toolCalls: observations.length, tools: toolNames(), ...usageFields(), ms: Date.now() - started });
        if (overBudget) return receiptResult(observations, input.clarifications) ?? budgetResult();
        if (signal.aborted) return { status: "cancelled", text: "Stopped. Check Activity before retrying any transaction." };
        // Never automatically repeat a run after tools might have acted.
        return receiptResult(observations, input.clarifications) ?? { status: "failed", text: "The agent could not finish this request. Check the model configuration and try again." };
      } finally {
        server.dispose();
        callerSignal.removeEventListener("abort", cancel);
      }
    },
  };
}
