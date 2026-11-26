// planner.ts
// No tools. Turns the request (+ loaded history) into a structured plan of
// plain-language subtasks, a direct answer when no tools are needed, or a
// clarifying question when information only the user has is missing.
// When resumed after a question, it also judges the user's reply (reply_verdict).

import { Agent, run, user, assistant, type AgentInputItem } from "@openai/agents";
import { z } from "zod";
import type { ChatMessage, Clarification, Plan } from "../ports/state-store.js";
import type { ToolInfo } from "../ports/tool-provider.js";
import type { AgentCallOptions } from "../orchestrator.js";
import { errorFields, flowLog } from "../flow-log.js";

export const PlanSchema = z.object({
  goal: z.string().describe("One sentence: what the user wants."),
  direct_answer: z
    .string()
    .nullable()
    .describe("Set when no tools are needed or the request is impossible with the available capabilities; then steps is empty."),
  clarifying_question: z
    .string()
    .nullable()
    .describe("Set when you need information only the user can give before you can plan; then steps is empty."),
  reply_verdict: z
    .enum(["answered", "unclear", "unrelated"])
    .nullable()
    .describe("Only when the input has a PENDING QUESTION: does the USER REPLY answer it? Otherwise null."),
  steps: z.array(
    z.object({
      id: z.string().describe('Short id like "s1".'),
      task: z.string().describe("Plain-language subtask. Self-contained: include concrete values (addresses etc.)."),
      depends_on: z.array(z.string()).describe("Ids of earlier steps whose results this step needs."),
      expected_output: z.string(),
      transaction_step_count: z.number().int().min(1).max(10).nullable()
        .describe("Count every requested transfer or transaction in the batch. Use null for lookup steps."),
    })
  ),
});

/** One line per tool, derived from what the MCP server actually exposes. */
export function capabilitySummary(tools: ToolInfo[]): string {
  if (tools.length === 0) return "No tools are available.";
  return tools.map((t) => `- ${t.description.split(/(?<=\.)\s/)[0] ?? t.name}`).join("\n");
}

function instructions(capabilities: string, maxSteps: number): string {
  return `You are the planner for a crypto wallet assistant. You do not run tools yourself.
An executor will run each step you write, one at a time, using these capabilities:
${capabilities}

Rules:
- Values written like <Placeholder_Number1> are placeholders for the user's real data (hidden for privacy). The word after "Placeholder_" identifies its type: <Placeholder_Public_address1> an address, <Placeholder_Eth_name1> an ENS name, <Placeholder_Contact_name1> a phonebook name, <Placeholder_Number1> a number, and <Placeholder_Transaction_hash1> a transaction hash. Copy them exactly. For a phonebook name, plan a recipient lookup before preparing a transaction. Never ask the user to repeat a value represented by a placeholder. The system substitutes the real value when a tool runs, so apart from that phonebook lookup, never plan a step to resolve, look up, convert or interpret a placeholder: put it directly into the task that uses it. A reply that is only a placeholder (e.g. "<Placeholder_Number1>") is simply the user's answer.
- Never invent or hardcode values (addresses, amounts, chain ids, prices). Use only what the user gave, earlier results, or what a step will look up.
- The user's connected wallet is the default sender for all transactions and queries. Never ask the user for their own wallet address.
- Never write a contract or token address from memory, even for well-known tokens. For a token named by symbol (USDC, DAI, ...), plan a lookup of its contract address for the chain, then use that result in later steps.
- CHAIN HANDLING:
  - If the user specifies a chain (e.g. "on Arbitrum", "on Base", "on Sepolia"), match it against the Allowed chains listed in CONTEXT. Use the corresponding numeric chain ID for the task.
  - If the user specifies a chain that is NOT listed in Allowed chains in CONTEXT, set direct_answer explaining that the requested chain is not permitted by their wallet's policy, state which chains are allowed, and return no steps.
  - If the user does not specify a chain, default to the connected chain ID (do NOT ask). If the token is not found on that chain, the lookup step will handle asking the user.
- Write each step as a plain-language task. Do NOT name tools or functions.
- Each task must be self-contained: copy concrete values (addresses, amounts, chains) into it, filling in references like "the other wallet" from the conversation history.
- Group closely related work into one step. Use at most ${maxSteps} steps.
- depends_on lists earlier step ids whose results the step needs; only reference earlier steps.
- NEVER put live data (balances, prices, on-chain state) in direct_answer unless that exact value already appears in an earlier assistant message. If it is not there, plan a step to fetch it. Never guess numbers.
- If the request can be answered without tools (greetings, general knowledge, repeating values already given earlier in this conversation), set direct_answer and return no steps.
- For a follow-up about a submitted transaction's status, hash, or receipt, return a direct answer pointing to the execution card or Activity. The app shows the hash and fetches details there. Do not plan tool calls for the follow-up.
- When wallet signing is enabled in CONTEXT, plan a transaction only if the user asks to send or execute it. If the user explicitly asks for a dry run without signing, explain that this chat prepares transactions for wallet signing and return no transaction steps.
- TRANSACTIONS: put all requested transactions in one final plan step. Enumerate them in order and set transaction_step_count to their total. A request for two transfers must contain both transfers in that one step. Include each recipient, amount, token, chain and calldata where needed. Put supporting lookups earlier and give them a null transaction_step_count. Ask a clarifying question if the requested batch is incomplete, or explain the 10-transaction limit if it is exceeded.
- If the request needs something the capabilities above cannot do (e.g. signing or broadcasting a transaction yourself, or anything that needs the user's private key), set direct_answer explaining what you cannot do, and return no steps.
- Otherwise direct_answer must be null.

ASKING THE USER
- Set clarifying_question (one short, specific question; no steps) only when information needed for the task is missing, cannot be found with the capabilities above, and is not already in the conversation. Examples: an amount the user did not give.
- Never ask about things the capabilities can look up. Never ask just to confirm.
- At most one of direct_answer, clarifying_question, or steps may be used.

CLARIFICATION REPLIES
If the input has a PENDING QUESTION and a USER REPLY, check the reply first and set reply_verdict:
- "answered": the reply gives the information you asked for. Then continue normally using ORIGINAL REQUEST + all answers: write the steps (or direct_answer, or one new clarifying_question only if something different is still missing).
- "unclear": the reply is about the question but does not give what you needed. Do not guess and do not make a plan: return no steps.
- "unrelated": the reply is about something else entirely. Return no steps.
Only build the plan once the reply actually answers the question.
If there is no PENDING QUESTION, reply_verdict must be null.`;
}

export interface PlannerInput extends AgentCallOptions {
  /** The run's original request (on a resume this is NOT the user's latest message). */
  request: string;
  history: ChatMessage[];
  /** Questions already answered in this run. */
  clarifications: Clarification[];
  /** Set when resuming after a planner question. */
  pending: { question: string; reply: string } | null;
}

export interface Planner {
  plan(input: PlannerInput): Promise<Plan>;
}

/** The final user message: the plain request, or a labelled block when clarifying. */
export function plannerMessage(input: PlannerInput): string {
  const meta: string[] = [];
  if (input.host?.transactionMode === "send") meta.push("Wallet signing is enabled for send requests");
  if (input.host?.walletAddress) meta.push(`Connected wallet: ${input.host.walletAddress}`);
  if (input.host?.walletChainId !== undefined) meta.push(`Connected chain ID: ${input.host.walletChainId}`);
  if (input.host?.allowedChains && input.host.allowedChains.length > 0) {
    const chains = input.host.allowedChains.map((c) => `${c.name} (${c.chainId})`).join(", ");
    meta.push(`Allowed chains: ${chains}`);
  }
  const contextPrefix = meta.length > 0 ? `[CONTEXT: ${meta.join(" | ")}]\n\n` : "";

  if (input.clarifications.length === 0 && !input.pending) return `${contextPrefix}${input.request}`;
  const parts = [`${contextPrefix}ORIGINAL REQUEST:\n${input.request}`];
  if (input.clarifications.length) {
    parts.push(
      "ANSWERED CLARIFICATIONS:\n" + input.clarifications.map((c) => `- Q: ${c.question}\n  A: ${c.answer}`).join("\n")
    );
  }
  if (input.pending) parts.push(`PENDING QUESTION:\n${input.pending.question}`, `USER REPLY:\n${input.pending.reply}`);
  return parts.join("\n\n");
}

/** For the last-resort attempt without the provider's JSON mode: the shape, spelled out. */
const JSON_REPLY_NOTE = `

Reply with ONLY one JSON object, no other text, with exactly these keys:
{"goal": string, "direct_answer": string | null, "clarifying_question": string | null,
 "reply_verdict": "answered" | "unclear" | "unrelated" | null,
 "steps": [{"id": string, "task": string, "depends_on": string[], "expected_output": string, "transaction_step_count": number | null}]}`;

/**
 * Parses a plan the model wrote as text (the last-resort attempt). Takes the outermost {...} and validates it with
 * the same schema as the structured attempts, so a plan that gets through is held to exactly the same rules.
 */
export function parsePlanText(text: string): Plan {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Planner reply contained no JSON object");
  let value: unknown;
  try {
    value = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error("Planner reply was not valid JSON");
  }
  const parsed = PlanSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Planner reply did not match the plan schema: ${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

export function createPlanner(opts: { model: string; tools: ToolInfo[]; maxSteps: number }): Planner {
  const baseInstructions = instructions(capabilitySummary(opts.tools), opts.maxSteps);
  const agent = new Agent({
    name: "Planner",
    instructions: baseInstructions,
    model: opts.model,
    outputType: PlanSchema,
  });
  // Same planner without the provider's JSON mode, for when that mode keeps rejecting the model's output.
  const textAgent = new Agent({ name: "PlannerText", instructions: baseInstructions + JSON_REPLY_NOTE, model: opts.model });

  return {
    async plan(planInput) {
      // The model is stateless: history is loaded from the DB by the caller every time.
      const input: AgentInputItem[] = [
        ...planInput.history.map((m) => (m.role === "user" ? user(m.content) : assistant(m.content))),
        user(plannerMessage(planInput)),
      ];
      // Small models sometimes emit JSON that misses the schema. Two attempts in the provider's JSON mode, then
      // one in plain text that we validate ourselves (the provider rejects a bad generation outright; this way a
      // near-miss can still be checked against the same schema).
      const { signal, host } = planInput;
      const runOptions = { maxTurns: 1, ...(signal ? { signal } : {}), ...(host ? { context: host } : {}) };
      const hasPending = planInput.pending !== null;
      let lastError: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (attempt < 3) {
            const result = await run(agent, input, runOptions);
            if (!result.finalOutput) throw new Error("Planner returned no plan");
            return validatePlan(result.finalOutput, opts.maxSteps, hasPending);
          }
          const result = await run(textAgent, input, runOptions);
          return validatePlan(parsePlanText(result.finalOutput ?? ""), opts.maxSteps, hasPending);
        } catch (e) {
          lastError = e;
          if (planInput.signal?.aborted) break; // stopped: don't retry
          flowLog("planner-executor", host, "planner.error", { attempt, ...errorFields(e) });
        }
      }
      throw lastError;
    },
  };
}

/**
 * Structural checks the schema can't express. Throws on an unusable plan.
 * Normalises so that exactly one outcome is set, in this order of precedence:
 * reply not answered > clarifying_question > direct_answer > steps.
 */
export function validatePlan(plan: Plan, maxSteps: number, hasPendingQuestion = false): Plan {
  // reply_verdict only means something when we asked a question. If the model
  // forgot it but still produced an outcome, the reply evidently answered.
  const reply_verdict = hasPendingQuestion ? (plan.reply_verdict ?? "answered") : null;
  const none = { direct_answer: null, clarifying_question: null, steps: [] };
  if (reply_verdict === "unclear" || reply_verdict === "unrelated") return { ...plan, ...none, reply_verdict };
  if (plan.clarifying_question?.trim()) return { ...plan, ...none, reply_verdict, clarifying_question: plan.clarifying_question };
  if (plan.direct_answer !== null) return { ...plan, ...none, reply_verdict, direct_answer: plan.direct_answer };
  plan = { ...plan, reply_verdict, direct_answer: null, clarifying_question: null };
  if (plan.steps.length === 0) throw new Error("Plan has no direct answer, no question and no steps");
  if (plan.steps.length > maxSteps) throw new Error(`Plan has ${plan.steps.length} steps (max ${maxSteps})`);
  const transactions = plan.steps.filter((step) => step.transaction_step_count != null);
  if (transactions.length > 1 || (transactions.length === 1 && transactions[0] !== plan.steps.at(-1))) {
    throw new Error("The complete transaction batch must be the final plan step");
  }
  const seen = new Set<string>();
  for (const s of plan.steps) {
    if (seen.has(s.id)) throw new Error(`Duplicate step id ${s.id}`);
    for (const d of s.depends_on) {
      if (!seen.has(d)) throw new Error(`Step ${s.id} depends on ${d}, which is not an earlier step`);
    }
    seen.add(s.id);
  }
  return plan;
}
