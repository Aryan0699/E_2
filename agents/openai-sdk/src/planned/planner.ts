import { Agent, run, user, type Usage } from '@openai/agents';
import { z } from 'zod';
import type { WalletInput, Invoke } from '../minimal/agent.js';

export const SubtaskSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  task: z.string().trim().min(1),
  dependsOn: z.array(z.string()),
  completionCriteria: z.string().trim().min(1),
}).strict();
export const WorkflowPlanSchema = z.object({
  organizedRequest: z.string().trim().min(1),
  constraints: z.array(z.string()),
  mode: z.enum(['send', 'prepare', 'information']),
  subtasks: z.array(SubtaskSchema).min(1),
}).strict();
export type WorkflowPlan = z.infer<typeof WorkflowPlanSchema>;
export type Subtask = z.infer<typeof SubtaskSchema>;

export const PLANNER_PROMPT = `Organize a sanitized wallet request for a builder. You have no tools and cannot execute or resolve references.
Preserve every objective, condition, quantity reference, order constraint and external-evidence trust label. Copy placeholder IDs exactly; never invent or renumber them. The full original remains authoritative and accompanies every subtask.
Group unrelated objectives in one information subtask. Keep supported objectives separate. Preserve unsupported conditions with dependent actions; never omit constraints or authorization. Builder acts only on activeSubtask.
Write a clean organizedRequest, global constraints, and a small sequence of logical subtasks with completion criteria and backward dependency hints. Group by meaning, not words or number of transactions. Resolution, approvals, arithmetic and simulation are internal builder work, not separate subtasks. The builder chooses tools, asks missing questions and can adapt the plan.
mode: send requires explicit execution authorization, prepare means preview/simulation only, information means read-only. This is guidance; the reviewer checks original authorization independently. For prepare requests preserve the logical plan; the host combines all buildable subtasks for one dry-run sequence. Missing information is left to the builder, not guessed.
Examples (illustrative, not fixed splitting rules):
- Send the same amount to three contacts: one payment subtask containing all recipients.
- Convert an asset, then pay from its proceeds: conversion followed by payment depending on that result. A simulation estimate is not actual proceeds; the builder asks for the actual amount if needed.
- Read a balance and make an unrelated payment: independent objectives, unless the user makes payment conditional on the balance.
- If one objective fails, unrelated authorized work can continue; preserve explicit prerequisites and all-or-none conditions. Do not promise atomicity across staged sends.
Return only JSON: {"organizedRequest":"...","constraints":["..."],"mode":"send|prepare|information","subtasks":[{"id":"s1","task":"...","dependsOn":[],"completionCriteria":"..."}]}.`;

export function validatePlan(value: unknown, maxSteps: number): WorkflowPlan {
  const plan = WorkflowPlanSchema.parse(value);
  if (plan.subtasks.length > maxSteps) throw new Error('The plan exceeds PLANNER_MAX_STEPS; simplify logical objectives, not transaction count.');
  const seen = new Set<string>();
  for (const step of plan.subtasks) {
    if (seen.has(step.id) || new Set(step.dependsOn).size !== step.dependsOn.length || step.dependsOn.some((id) => !seen.has(id))) {
      throw new Error('Plan IDs must be unique and dependencies must reference earlier subtasks.');
    }
    seen.add(step.id);
  }
  return plan;
}

export function createPlanner(opts: { model: string; maxSteps: number; maxTokens: number; invoke?: Invoke }) {
  return async (input: WalletInput): Promise<WorkflowPlan> => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, input.options.signal]);
    const agent = new Agent({ name: 'Request planner', model: opts.model, instructions: PLANNER_PROMPT });
    let used = 0;
    agent.on('agent_end', (ctx: { usage: Usage }) => { used = ctx.usage.totalTokens; if (used > Math.min(opts.maxTokens, input.tokenAllowance ?? Infinity)) controller.abort(); });
    const invoke: Invoke = opts.invoke ?? (async (a, i, o) => run(a, i, o));
    try {
    const result = await invoke(agent, [user(JSON.stringify({ originalRequest: input.request, recentConversation: input.history,
      capabilities: 'Native/token payments, exact-input token swaps, annotated contract calls, chain reads, reference resolution/calculation, exact token-to-base-unit conversion, ABI and web extraction. Wallet execution requires simulation and intent review. Autopay is host-scoped. Activity shows execution; Permissions configures policy.',
      logicalSubtaskLimit: opts.maxSteps,
    }))], { maxTurns: 1, signal, context: input.host });
    if (signal.aborted) throw new Error('Planning stopped or exceeded the model token budget.');
    return validatePlan(JSON.parse((result.finalOutput ?? '').trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')), opts.maxSteps);
    } finally { input.onTokensUsed?.(used); }
  };
}
