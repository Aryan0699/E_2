// answerer.ts
// No tools. Writes the final user-facing answer from the step results.

import { Agent, run } from "@openai/agents";
import type { Clarification } from "../ports/state-store.js";
import type { AgentCallOptions } from "../orchestrator.js";

const INSTRUCTIONS = `Write the final answer to the user's request from the step results provided.
- Use only facts in the step results and the user's clarifications. Do not invent values.
- If the user clarified something (e.g. chose an option), respect that choice in the answer.
- Keep exact numbers. For wei values also show the ETH amount (1 ETH = 10^18 wei).
- Be concise.`;

export interface Answerer {
  answer(request: string, stepSummary: string, clarifications: Clarification[], call?: AgentCallOptions): Promise<string>;
}

export function createAnswerer(opts: { model: string }): Answerer {
  const agent = new Agent({ name: "Answerer", instructions: INSTRUCTIONS, model: opts.model });
  return {
    async answer(request, stepSummary, clarifications, call = {}) {
      // The Answerer has no chat history, so the Q&A of this run is passed explicitly.
      const qa = clarifications.length
        ? `\n\nUser clarifications:\n${clarifications.map((c) => `- Q: ${c.question}\n  A: ${c.answer}`).join("\n")}`
        : "";
      const result = await run(agent, `User request: ${request}${qa}\n\nStep results:\n${stepSummary}`, {
        maxTurns: 1,
        ...(call.signal ? { signal: call.signal } : {}),
        ...(call.host ? { context: call.host } : {}),
      });
      return result.finalOutput ?? "";
    },
  };
}
