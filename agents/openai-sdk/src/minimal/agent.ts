import { Agent, run, user, assistant, type AgentInputItem, type MCPServer, type Usage } from "@openai/agents";
import { z } from "zod";
import type { ChatHost, ChatTurnOptions, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import type { ChatMessage, Clarification } from "../ports/state-store.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import { object, PREPARE_TOOLS, turnTools, type Observation } from "./tools.js";
import { errorFields, flowLog } from "../flow-log.js";

export interface WalletInput {
  request: string;
  history: ChatMessage[];
  clarifications: Clarification[];
  host: ChatHost;
  options: ChatTurnOptions;
}
export interface WalletResult { status: "completed" | "failed" | "waiting" | "cancelled"; text: string }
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
  };
  return [
    ...input.history.map((m) => m.role === "user" ? user(m.content) : assistant(m.content)),
    user(`HOST CONTEXT:\n${JSON.stringify(context)}\n\nORIGINAL REQUEST:\n${input.request}\n\nCLARIFICATION ANSWERS:\n${JSON.stringify(input.clarifications.map(({ question, answer }) => ({ question, answer })))}`),
  ];
}

/** Transaction claims come from observed tool receipts, including if final model formatting fails. */
export function receiptResult(observations: Observation[]): WalletResult | null {
  const prepared = observations.filter((o) => PREPARE_TOOLS.has(o.tool));
  if (!prepared.length) return null;
  const proposal = prepared.find((o) => (o.tool === "propose_transaction" || o.tool === "swap_tokens" || o.tool === "continue_swap") && object(o.result).status === "awaiting_signature");
  const latest = proposal ?? prepared.at(-1)!;
  const r = object(latest.result);
  const dropped = Array.isArray(r.droppedSteps) && r.droppedSteps.length
    ? `\nDropped steps: ${JSON.stringify(r.droppedSteps)}` : "";
  if (!latest.failed && (latest.tool === "propose_transaction" || latest.tool === "swap_tokens" || latest.tool === "continue_swap") && typeof r.ticketId === "string" && r.ticketId) {
    return { status: "completed", text: `Transaction proposal ready for review in Activity. Approve and sign in your wallet; nothing has been sent. Submitting this transaction costs network gas in the chain's native currency.\nTicket: ${r.ticketId}${dropped}${latest.tool === "swap_tokens" && typeof r.message === "string" ? "\n" + r.message : ""}` };
  }
  if (!latest.failed && latest.tool === "simulate_transaction" && r.status === "simulation_passed" && typeof r.simulationId === "string") {
    return { status: "completed", text: `Dry run passed. Nothing was proposed or sent.\nSimulation: ${r.simulationId}\n${JSON.stringify(r.simulation ?? {})}${dropped}` };
  }
  const reason = object(r.error).code ?? r.reasonCode ?? r.errorCode ?? r.status ?? "UNKNOWN_OUTCOME";
  const detail = typeof r.message === "string" ? ` ${r.message}` : "";
  return { status: "failed", text: `Transaction preparation stopped (${String(reason)}).${detail} Check Activity before submitting another proposal.` };
}

export function interpretReply(text: string, observations: Observation[]): WalletResult {
  const receipt = receiptResult(observations);
  if (receipt) return receipt;
  let parsed: z.infer<typeof Reply>;
  try {
    // Accept a single JSON fence, but never arbitrary prose as successful execution.
    const clean = text.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
    parsed = Reply.parse(JSON.parse(clean));
  } catch {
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
}): WalletAgent {
  return {
    async execute(input) {
      const started = Date.now();
      const observations: Observation[] = [];
      const { signal: callerSignal, onEvent } = input.options;
      // Own controller so the token budget can stop the run; caller cancellation still propagates.
      const controller = new AbortController();
      const signal = controller.signal;
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener("abort", () => controller.abort(), { once: true });
      // Tools in call order, failed ones marked with "!", e.g. "resolve,propose_transaction!".
      const toolNames = () => observations.map((o) => o.tool + (o.failed ? "!" : "")).join(",") || "none";
      let usage: Usage | undefined;
      let overBudget = false;
      const budget = opts.maxTokensPerTurn ?? Infinity;
      const usageFields = () => ({
        requests: usage?.requests ?? 0, inTokens: usage?.inputTokens ?? 0,
        outTokens: usage?.outputTokens ?? 0, totalTokens: usage?.totalTokens ?? 0,
      });
      const track = (ctx: { usage: Usage }) => {
        usage = ctx.usage;
        if (!overBudget && usage.totalTokens > budget) {
          overBudget = true;
          flowLog("minimal-wallet", input.host, "budget.exceeded", { ...usageFields(), limit: budget });
          controller.abort();
        }
      };
      const server = turnTools({
        ...opts, host: input.host, observations,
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
        text: `Stopped: this request used ${usage?.totalTokens ?? 0} tokens, over the per-turn limit of ${budget}. Check Activity before retrying any transaction.`,
      });
      onEvent({ type: "planning" });
      onEvent({ type: "planned", steps: 1 });
      try {
        flowLog("minimal-wallet", input.host, "model.start", { model: opts.model, history: input.history.length, clarifications: input.clarifications.length, maxTurns: opts.maxTurns });
        const invoke: Invoke = opts.invoke ?? (async (a, i, o) => run(a, i, o));
        const result = await invoke(agent, modelInput(input), { maxTurns: opts.maxTurns, signal, context: input.host });
        console.log(
          "model result:",
          JSON.stringify(result, null, 2)
        );
        if (overBudget) return receiptResult(observations) ?? budgetResult();
        if (signal.aborted) return { status: "cancelled", text: "Stopped. Check Activity before retrying any transaction." };
        onEvent({ type: "answering" });
        const reply = interpretReply(result.finalOutput ?? "", observations);
        flowLog("minimal-wallet", input.host, "model.end", { status: reply.status, toolCalls: observations.length, tools: toolNames(), ...usageFields(), ms: Date.now() - started });
        return reply;
      } catch (error) {
        const detail = error instanceof Error ? error.message.replace(/\s+/g, " ").slice(0, 200) : undefined;
        flowLog("minimal-wallet", input.host, "model.error", { ...errorFields(error), detail, toolCalls: observations.length, tools: toolNames(), ...usageFields(), ms: Date.now() - started });
        if (overBudget) return receiptResult(observations) ?? budgetResult();
        if (signal.aborted) return { status: "cancelled", text: "Stopped. Check Activity before retrying any transaction." };
        // Never automatically repeat a run after tools might have acted.
        return receiptResult(observations) ?? { status: "failed", text: "The agent could not finish this request. Check the model configuration and try again." };
      }
    },
  };
}
