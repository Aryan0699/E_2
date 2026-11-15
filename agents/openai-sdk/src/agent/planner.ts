// planner.ts
// No tools. Turns the request (+ loaded history) into a structured plan of
// plain-language subtasks, or a direct answer when no tools are needed.

import { Agent, run, user, assistant, type AgentInputItem } from "@openai/agents";
import { z } from "zod";
import type { ChatMessage, Plan } from "../ports/state-store.js";
import type { ToolInfo } from "../ports/tool-provider.js";

export const PlanSchema = z.object({
  goal: z.string().describe("One sentence: what the user wants."),
  direct_answer: z
    .string()
    .nullable()
    .describe("Set when no tools are needed or the request is impossible with the available capabilities; then steps is empty."),
  steps: z.array(
    z.object({
      id: z.string().describe('Short id like "s1".'),
      task: z.string().describe("Plain-language subtask. Self-contained: include concrete values (addresses etc.)."),
      depends_on: z.array(z.string()).describe("Ids of earlier steps whose results this step needs."),
      expected_output: z.string(),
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
- Write each step as a plain-language task. Do NOT name tools or functions.
- Each task must be self-contained: copy concrete values (addresses, amounts, chains) into it, resolving references like "the other wallet" from the conversation history.
- Group closely related work into one step. Use at most ${maxSteps} steps.
- depends_on lists earlier step ids whose results the step needs; only reference earlier steps.
- NEVER put live data (balances, prices, on-chain state) in direct_answer unless that exact value already appears in an earlier assistant message. If it is not there, plan a step to fetch it. Never guess numbers.
- If the request can be answered without tools (greetings, general knowledge, repeating values already given earlier in this conversation), set direct_answer and return no steps.
- If the request needs something the capabilities above cannot do (e.g. sending funds, signing), set direct_answer explaining what you cannot do, and return no steps.
- Otherwise direct_answer must be null.`;
}

export interface Planner {
  plan(request: string, history: ChatMessage[]): Promise<Plan>;
}

export function createPlanner(opts: { model: string; tools: ToolInfo[]; maxSteps: number }): Planner {
  const agent = new Agent({
    name: "Planner",
    instructions: instructions(capabilitySummary(opts.tools), opts.maxSteps),
    model: opts.model,
    outputType: PlanSchema,
  });

  return {
    async plan(request, history) {
      // The model is stateless: history is loaded from the DB by the caller every time.
      const input: AgentInputItem[] = [
        ...history.map((m) => (m.role === "user" ? user(m.content) : assistant(m.content))),
        user(request),
      ];
      // Small models sometimes emit JSON that misses the schema; retry once.
      let lastError: unknown;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const result = await run(agent, input, { maxTurns: 1 });
          if (!result.finalOutput) throw new Error("Planner returned no plan");
          return validatePlan(result.finalOutput, opts.maxSteps);
        } catch (e) {
          lastError = e;
          console.error(`[planner] attempt ${attempt} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      throw lastError;
    },
  };
}

/** Structural checks the schema can't express. Throws on an unusable plan. */
export function validatePlan(plan: Plan, maxSteps: number): Plan {
  if (plan.direct_answer !== null) return { ...plan, steps: [] };
  if (plan.steps.length === 0) throw new Error("Plan has neither a direct answer nor steps");
  if (plan.steps.length > maxSteps) throw new Error(`Plan has ${plan.steps.length} steps (max ${maxSteps})`);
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
