// answerer.ts
// No tools. Writes the final user-facing answer from the step results.

import { Agent, run } from "@openai/agents";
import type { Clarification } from "../ports/state-store.js";
import type { AgentCallOptions } from "../orchestrator.js";
import { addBuiltTxn } from "./state.js";

const INSTRUCTIONS = `Write the final answer to the user's request from the step results provided.
- Use only facts in the step results and the user's clarifications. Do not invent values.
- If the user clarified something (e.g. chose an option), respect that choice in the answer.
- Keep exact numbers. For wei values also show the ETH amount (1 ETH = 10^18 wei).
- If a step proposed a transaction and it is awaiting the user's signature, say it is ready for review: the user approves and signs it in their wallet from the Activity page. Give the ticketId. Never say it was sent: nothing is sent until the user signs.
- If a step only simulated a transaction (a dry run), say nothing was proposed or sent, and report what the simulation found.
- If a check stopped it (policy, simulation), explain why in plain words using the reason given.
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
