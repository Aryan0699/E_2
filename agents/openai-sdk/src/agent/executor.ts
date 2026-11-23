// executor.ts
// Runs ONE plain-language subtask with the MCP tools and returns
// { status, output, error, question, reply_verdict }. status "needs_input" pauses the
// run so the orchestrator can ask the user; on resume it judges the user's reply.
// Knows nothing about the DB or the MCP transport.

import { Agent, run, type MCPServer } from "@openai/agents";
import { z } from "zod";
import type { Clarification, ReplyVerdict } from "../ports/state-store.js";
import type { AgentCallOptions } from "../orchestrator.js";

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
- Use tools to get facts. Never guess or invent values (addresses, balances, prices).
- Copy numbers exactly as the tools return them. Keep integer units (e.g. wei) as strings; you may add a human-readable conversion next to them.
- If a tool returns an error, or no tool can do the task, return status "failed" with a short error.
- Context from earlier steps may be provided; use it, but do not redo those steps.
- Do only the task given.
- Values written like <Placeholder_Public_address1> or <Resolved1> are placeholders for the user's real data. Pass them to tools exactly as written; never guess or invent the real value. Tool results may contain placeholders too: copy them as they are.

ASKING THE USER
- If the task cannot be done because information only the user can give is missing (it is not in the task, the context, or anything the tools can look up), do not guess: return status "needs_input" with one short, specific question in "question".
- Ask before doing anything, not halfway through.

CLARIFICATION REPLIES
If the input contains "You asked the user" and "User replied", check the reply first and set reply_verdict:
- "answered": it gives what you needed. Continue the task with it. If something different is still missing, return "needs_input" with a new question.
- "unclear": it is about your question but does not give what you needed. Do not call tools, do not guess: return status "needs_input".
- "unrelated": it is about something else. Do not call tools: return status "needs_input".
Otherwise reply_verdict is null.

When you are done, reply with ONLY this JSON object and nothing else:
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
  /** Outputs of the step's depends_on steps, already formatted. */
  context: string | null;
  /** Questions the user already answered in this run. */
  clarifications: Clarification[];
  /** Set when resuming this step after it asked the user something. */
  pending: { question: string; reply: string } | null;
}

export function executorMessage(input: ExecutorInput): string {
  const parts = [`Task: ${input.task}`];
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
  agent.on("agent_tool_start", (_ctx, tool, details) => {
    const call = details.toolCall;
    opts.events?.onToolStart?.(tool.name, call.type === "function_call" ? call.arguments : "");
  });
  agent.on("agent_tool_end", (_ctx, tool, result) => opts.events?.onToolEnd?.(tool.name, result));

  return {
    async execute(input) {
      try {
        // maxTurns belongs on run(), not on the Agent.
        const { signal, host } = input;
        const result = await run(agent, executorMessage(input), {
          maxTurns: opts.maxTurns,
          ...(signal ? { signal } : {}),
          ...(host ? { context: host } : {}),
        });
        return parseExecutorReply(result.finalOutput ?? "", input.pending !== null);
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        return { status: "failed", output: null, error, question: null, reply_verdict: null };
      }
    },
  };
}
