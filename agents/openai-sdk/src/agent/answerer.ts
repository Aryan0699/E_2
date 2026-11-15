// answerer.ts
// No tools. Writes the final user-facing answer from the step results.

import { Agent, run } from "@openai/agents";

const INSTRUCTIONS = `Write the final answer to the user's request from the step results provided.
- Use only facts in the step results. Do not invent values.
- Keep exact numbers. For wei values also show the ETH amount (1 ETH = 10^18 wei).
- Be concise.`;

export interface Answerer {
  answer(request: string, stepSummary: string): Promise<string>;
}

export function createAnswerer(opts: { model: string }): Answerer {
  const agent = new Agent({ name: "Answerer", instructions: INSTRUCTIONS, model: opts.model });
  return {
    async answer(request, stepSummary) {
      const result = await run(agent, `User request: ${request}\n\nStep results:\n${stepSummary}`, { maxTurns: 1 });
      return result.finalOutput ?? "";
    },
  };
}
