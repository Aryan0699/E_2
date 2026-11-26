// executor.ts
// Runs ONE plain-language subtask with the MCP tools and returns
// { status, output, error, question, reply_verdict }. status "needs_input" pauses the
// run so the orchestrator can ask the user; on resume it judges the user's reply.
// Knows nothing about the DB or the MCP transport.

import { Agent, run, type MCPServer } from "@openai/agents";
import { z } from "zod";
import type { Clarification, ReplyVerdict } from "../ports/state-store.js";
import type { AgentCallOptions } from "../orchestrator.js";
import { errorFields, flowLog, toolResultFields, type FlowScope } from "../flow-log.js";

export const ExecutorOutput = z.object({
  status: z.enum(["success", "failed", "needs_input"]),
  output: z.string().nullable().describe("The result of the task, including the exact values the tools returned. null on failure."),
  error: z.string().nullable().describe("Why the task could not be completed. null on success."),
  // Optional in the reply (small models omit them); normalised to null below.
  question: z.string().nullish().describe("needs_input only: one short question for the user."),
  reply_verdict: z.enum(["answered", "unclear", "unrelated"]).nullish(),
});

export interface ExecutorResult {
  status: "success" | "failed" | "needs_input";
  output: string | null;
  error: string | null;
  question: string | null;
  reply_verdict: ReplyVerdict | null;
}

const INSTRUCTIONS = `You complete exactly one task using the tools you have.

ACTIONS AND TOOL EXECUTION:
- Use the appropriate tool for each task. For a transaction, call simulate_transaction once.
- For a single native ETH transfer in a signed-in chat, call build_txn first and pass its draftId alone to simulate_transaction. For supported batches and the CLI, use the inline steps input.
- In wallet-enabled chat, simulate_transaction is the required check before the app opens the wallet. Use it only when the user asks to send or execute. If the task is only a dry run, explain that this chat prepares transactions for wallet signing and do not call transaction tools.
- If wallet signing is unavailable, report the simulation as a preview.
- For a status, hash, or receipt follow-up about a submitted transaction, direct the user to the execution card or Activity. Do not use any tool for this, including read_chain.
- Stop making transaction tool calls after simulation. Report denials, failed steps, and any promotionError. A passing simulation with a ticketId is ready for wallet review and signing. A passing simulation without one does not start the wallet. Never claim a transaction was sent.

PLACEHOLDERS (the user's real values, hidden for privacy)
Values written like <Placeholder_Number1> stand for real values the system already holds. The word between
"Placeholder_" and the number tells you what the value is:
- <Placeholder_Public_address1>: a 0x wallet or contract address
- <Placeholder_Eth_name1>: an ENS name such as alice.eth
- <Placeholder_Contact_name1>: a name from the user's phonebook
- <Placeholder_Number1>: a number: an amount, a chain id, a block number, a count
- <Placeholder_Transaction_hash1>: a transaction hash
- <Placeholder_Email_id1>, <Placeholder_Phone_number1>: contact details
- <Placeholder_Public_address2>: an address returned by the resolve tool
Rules:
- A placeholder IS the value. Put it in the tool argument exactly as written, in any field that expects that kind
  of value, including number fields such as chain_id or amounts: write it as a string in quotes, e.g.
  "chain_id": "<Placeholder_Number1>". The system replaces it with the real value before the tool runs.
- Never ask the user for the real value behind a placeholder, and never say a placeholder is missing or invalid.
- Tool results may contain placeholders too: copy them as they are.
- For a plain contact name or <Placeholder_Contact_nameN>, call resolve with its name field first.
  Use the returned <Placeholder_Public_addressN> as the recipient in later tools.
  If resolve reports no phonebook entry, ask the user for the address or ENS name.

NO INVENTED VALUES
- Use tools to get facts. Never guess, invent or hardcode addresses, amounts, balances, prices, chain ids or hashes.
- Never write a contract or token address from memory, even for well-known tokens. For a token named by symbol
  (USDC, DAI, ...), get its address and decimals with lookup_token. If lookup_token does not know it, return status
  "needs_input" asking the user for the token's contract address.
- Copy values exactly as the task, the context or the tools give them. Keep integer units (e.g. wei) as strings; you
  may add a human-readable conversion next to them.
- If a tool returns an error, you may fix the FORM of your call once (a missing field, a wrong field name, a value in
  the wrong format). Never replace a value the user or the task gave (an address, amount, chain, token) with a
  different one, even if the error suggests other values: answering about a different chain or address than asked
  is wrong. In that case, or if no tool can do the task, return status "failed" and say why, including what the
  error suggests (e.g. which chains are supported).

SCOPE
- Do only the task given. Context from earlier steps may be provided; use it, but do not redo those steps.

ASKING THE USER
- Only when a value the task needs is not in the task, the context, any placeholder, or anything the tools can look
  up (for example the user never said how much to send): return status "needs_input" with one short question.
- Use available lookup tools before asking. If a lookup reports that the required value is missing,
  return status "needs_input" with one short question.

CLARIFICATION REPLIES
If the input contains "You asked the user" and "User replied", set reply_verdict:
- "answered": the reply (placeholders count as real values) gives what you needed: continue the task with it.
- "unclear": it is about your question but does not give what you needed: return status "needs_input".
- "unrelated": it is about something else: return status "needs_input".
Otherwise reply_verdict is null.

JSON is a text response format, not a tool. Never call a function named JSON, json, or final_answer.
Call only tools listed in the tool definitions. When done, write this JSON as assistant response text:
{"status": "success" | "failed" | "needs_input", "output": string | null, "error": string | null, "question": string | null, "reply_verdict": "answered" | "unclear" | "unrelated" | null}`;

// Some OpenAI-compatible providers (e.g. Groq) reject structured output combined with
// tool calling, so the Executor answers in text and we validate the JSON ourselves.
export function parseExecutorReply(text: string, hasPendingQuestion = false): ExecutorResult {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = ExecutorOutput.safeParse(JSON.parse(text.slice(start, end + 1)));
      if (parsed.success) return normalise(parsed.data, hasPendingQuestion);
    } catch {
      /* not JSON */
    }
  }
  const trimmed = text.trim();
  return trimmed
    ? normalise({ status: "success", output: trimmed, error: null }, hasPendingQuestion)
    : { status: "failed", output: null, error: "Executor returned no output", question: null, reply_verdict: null };
}

function normalise(r: z.infer<typeof ExecutorOutput>, hasPendingQuestion: boolean): ExecutorResult {
  // reply_verdict only means something when resuming after a question; if the model
  // forgot it but carried on, the reply evidently answered.
  const reply_verdict = hasPendingQuestion ? (r.reply_verdict ?? "answered") : null;
  const question = r.question?.trim() || null;
  // A real new question needs text; an unclear/unrelated verdict reuses the stored question.
  const judgedNotAnswered = reply_verdict === "unclear" || reply_verdict === "unrelated";
  if (r.status === "needs_input" && !question && !judgedNotAnswered) {
    return { status: "failed", output: null, error: "Executor asked for input without a question", question: null, reply_verdict };
  }
  return { status: r.status, output: r.output, error: r.error, question, reply_verdict };
}

export interface ExecutorInput extends AgentCallOptions {
  task: string;
  transactionStepCount?: number | null;
  /** Outputs of the step's depends_on steps, already formatted. */
  context: string | null;
  /** Questions the user already answered in this run. */
  clarifications: Clarification[];
  /** Set when resuming this step after it asked the user something. */
  pending: { question: string; reply: string } | null;
}

export function executorMessage(input: ExecutorInput): string {
  const parts = [`Task: ${input.task}`];
  if (input.transactionStepCount) {
    parts.push(`The planned transaction batch has ${input.transactionStepCount} steps. Include every step in order.`);
  }
  if (input.host?.turnId) {
    parts.push(input.host.transactionMode === "send"
      ? "Wallet signing is enabled for send requests in this chat."
      : "Wallet signing is unavailable in this chat.");
  }
  if (input.context) parts.push(`Results from earlier steps:\n${input.context}`);
  if (input.clarifications.length) {
    parts.push("Earlier answers from the user:\n" + input.clarifications.map((c) => `- Q: ${c.question}\n  A: ${c.answer}`).join("\n"));
  }
  if (input.pending) parts.push(`You asked the user: ${input.pending.question}\nUser replied: ${input.pending.reply}`);
  return parts.join("\n\n");
}

export interface ToolEvents {
  onToolStart?(toolName: string, args: string): void;
  onToolEnd?(toolName: string, result: string): void;
}

export interface Executor {
  execute(input: ExecutorInput): Promise<ExecutorResult>;
}

/** Attempts per step when the model writes a tool call the provider cannot parse (nothing ran, so it is safe). */
const MAX_ATTEMPTS = 3;

/**
 * The ticketId from a simulation tool result that created a new wallet ticket, else null. Accepts the
 * shapes a tool result arrives in: the JSON object itself, or MCP text content (an item, an array, or { content }).
 */
export function shownTicketId(result: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(result);
  } catch {
    return null;
  }
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    const record = item as Record<string, unknown> | null;
    if (!record || typeof record !== "object") continue;
    if (record["status"] === "simulation_passed" && record["ticketCreated"] === true && typeof record["ticketId"] === "string") return record["ticketId"];
    if (typeof record["text"] === "string") {
      const inner = shownTicketId(record["text"]);
      if (inner) return inner;
    }
    if (Array.isArray(record["content"])) {
      const inner = shownTicketId(JSON.stringify(record["content"]));
      if (inner) return inner;
    }
  }
  return null;
}

/**
 * The provider rejected the model's tool call because its arguments were not valid JSON (e.g. Groq:
 * "400 Failed to parse tool call arguments as JSON", code tool_use_failed). No tool was called.
 */
export function isMalformedToolCall(message: string): boolean {
  return /failed to parse tool call arguments|tool_use_failed|tool call validation failed/i.test(message);
}

export function createExecutor(opts: {
  model: string;
  mcpServers: MCPServer[];
  maxTurns: number;
  events?: ToolEvents;
}): Executor {
  const agent = new Agent({
    name: "Executor",
    instructions: INSTRUCTIONS,
    model: opts.model,
    mcpServers: opts.mcpServers,
  });
  // Run contexts (one fresh object per attempt) in which a tool was started: such an attempt is never retried,
  // because the tool may already have acted (e.g. stored a proposal).
  const toolStarted = new WeakSet<object>();
  // The call each run context belongs to, so a started transaction is reported to that call's turn only.
  const ticketSinks = new WeakMap<object, (ticketId: string) => void>();
  agent.on("agent_tool_start", (ctx, tool, details) => {
    flowLog("planner-executor", ctx.context as FlowScope, "tool.start", { tool: tool.name });
    if (ctx.context && typeof ctx.context === "object") toolStarted.add(ctx.context);
    const call = details.toolCall;
    opts.events?.onToolStart?.(tool.name, call.type === "function_call" ? call.arguments : "");
  });
  agent.on("agent_tool_end", (ctx, tool, result) => {
    if (tool.name === "simulate_transaction" && ctx.context && typeof ctx.context === "object") {
      const ticketId = shownTicketId(result);
      if (ticketId) ticketSinks.get(ctx.context)?.(ticketId);
    }
    opts.events?.onToolEnd?.(tool.name, result);
  });

  return {
    async execute(input) {
      const { signal, host } = input;
      for (let attempt = 1; ; attempt += 1) {
        const started = Date.now();
        flowLog("planner-executor", host, "executor.start", { attempt, model: opts.model });
        // A fresh context object per attempt (a copy of the trusted host), so tool starts are tracked per attempt.
        const context: object = host?.turnId ? { ...host, expectedTransactionSteps: input.transactionStepCount ?? 0 } : { ...host };
        if (input.onTicket) ticketSinks.set(context, input.onTicket);
        try {
          // maxTurns belongs on run(), not on the Agent.
          const result = await run(agent, executorMessage(input), {
            maxTurns: opts.maxTurns,
            ...(signal ? { signal } : {}),
            context,
          });
          const reply = parseExecutorReply(result.finalOutput ?? "", input.pending !== null);
          flowLog("planner-executor", host, "executor.end", { status: reply.status, ms: Date.now() - started });
          return reply;
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          const retry =
            attempt < MAX_ATTEMPTS && !signal?.aborted && isMalformedToolCall(error) && !toolStarted.has(context);
          flowLog("planner-executor", host, "executor.error", { ...errorFields(e), attempt, retry, toolsStarted: toolStarted.has(context), ms: Date.now() - started });
          if (retry) {
            flowLog("planner-executor", host, "executor.retry", { nextAttempt: attempt + 1, reason: "malformed_tool_call" });
            continue;
          }
          return { status: "failed", output: null, error, question: null, reply_verdict: null };
        }
      }
    },
  };
}
