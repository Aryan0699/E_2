// route.ts
// The routing decision, as one pure function: the LLM's tool choice decides first. On the standard tool the zod
// mapping still runs and any leftover overrides the choice to RAG (recorded as an LLM misjudgement).

import type { MappedSpec } from './spec.js';

export const ROUTING_MODES = ['llm_judge'] as const;
export type RoutingMode = (typeof ROUTING_MODES)[number];
export type ToolChoice = 'standard' | 'custom';

export type RouteDecision =
  | { readonly route: 'openzeppelin' | 'rag'; readonly overridden: boolean; readonly notes: readonly string[] }
  | { readonly route: 'fix'; readonly problems: readonly string[] }
  | { readonly route: 'clarify'; readonly question: string };

export function decideRoute(input: {
  readonly mode: RoutingMode;
  readonly tool: ToolChoice;
  /** null for the custom tool (no spec mapping). */
  readonly mapped: MappedSpec | null;
}): RouteDecision {
  const { mode, tool, mapped } = input;
  if (mapped && mapped.errors.length) return { route: 'fix', problems: mapped.errors };

  const notes: string[] = [];
  if (tool === 'custom') return { route: 'rag', overridden: false, notes };
  if (!mapped) return { route: 'rag', overridden: true, notes };
  // Leftovers first: a request going to custom generation must not be asked OpenZeppelin-only questions.
  if (mapped.leftovers.length > 0) return { route: 'rag', overridden: true, notes: [...notes, 'zod_found_extra_fields'] };
  if (mapped.clarification) return { route: 'clarify', question: mapped.clarification };
  return { route: 'openzeppelin', overridden: false, notes };
}
