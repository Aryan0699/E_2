// executor.ts
// Runs ONE plain-language subtask with the MCP tools and returns { status, output, error }.
// Knows nothing about the DB or the MCP transport.

import { Agent, run, type MCPServer } from "@openai/agents";
import { z } from "zod";
import type { StepResult } from "../ports/state-store.js";

export const ExecutorOutput = z.object({
  status: z.enum(["success", "failed"]),
  output: z.string().nullable().describe("The result of the task, including the exact values the tools returned. null on failure."),
  error: z.string().nullable().describe("Why the task could not be completed. null on success."),
});

const INSTRUCTIONS = `You complete exactly one task using the tools you have.
- Use tools to get facts. Never guess or invent values (addresses, balances, prices).
- Copy numbers exactly as the tools return them. Keep integer units (e.g. wei) as strings; you may add a human-readable conversion next to them.
- If a tool returns an error, or no tool can do the task, return status "failed" with a short error.
- Context from earlier steps may be provided; use it, but do not redo those steps.
- Do only the task given.

When you are done, reply with ONLY this JSON object and nothing else:
{"status": "success" | "failed", "output": string | null, "error": string | null}`;

// Some OpenAI-compatible providers (e.g. Groq) reject structured output combined with
// tool calling, so the Executor answers in text and we validate the JSON ourselves.
export function parseExecutorReply(text: string): StepResult {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = ExecutorOutput.safeParse(JSON.parse(text.slice(start, end + 1)));
      if (parsed.success) return parsed.data;
    } catch {
      /* not JSON */
    }
  }
  const trimmed = text.trim();
  return trimmed
    ? { status: "success", output: trimmed, error: null }
    : { status: "failed", output: null, error: "Executor returned no output" };
}

export interface ToolEvents {
  onToolStart?(toolName: string, args: string): void;
  onToolEnd?(toolName: string, result: string): void;
}

export interface Executor {
  execute(task: string, context: string | null): Promise<StepResult>;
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
    async execute(task, context) {
      const input = context ? `Task: ${task}\n\nResults from earlier steps:\n${context}` : `Task: ${task}`;
      try {
        // maxTurns belongs on run(), not on the Agent.
        const result = await run(agent, input, { maxTurns: opts.maxTurns });
        return parseExecutorReply(result.finalOutput ?? "");
      } catch (e) {
        return { status: "failed", output: null, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}
