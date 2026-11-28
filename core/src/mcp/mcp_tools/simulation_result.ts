// mcp_tools/simulation_result.ts
// Read-only: a stored simulation (simulation_results) for the authenticated user, in the model's view only.
// Works for dry runs (simulate_transaction) and proposals (propose_transaction: its ticketId is the run's id).

import { z } from "zod";

import type { HostContext, OrchestratorResult } from "../../orchestrator/index.js";
import type { OrchestratorRunRecord } from "../../repositories/orchestrator-runs/index.js";
import { ToolError, invalidInput } from "../utils/errors.js";
import { toSimulationView, type SimulateTransactionResult } from "./simulate_transaction.js";

const MAX_LIST = 10;

export const SimulationResultSchema = z.object({
  simulationId: z.string().trim().min(1).max(128).optional()
    .describe("A simulationId from simulate_transaction or a ticketId from propose_transaction. Omit to list recent ones."),
  limit: z.number().int().min(1).max(MAX_LIST).optional()
    .describe(`How many recent simulations to list when simulationId is omitted (default 5, max ${MAX_LIST}).`),
}).strict();

export type SimulationResultInput = z.infer<typeof SimulationResultSchema>;

/**
 * `proposal`: has an execution ticket (follow it with execution_status / execution_transactions).
 * `dry_run`: no ticket at lookup time. A trusted chat host may later publish an intent-reviewed send simulation.
 */
export type SimulationKind = "dry_run" | "proposal";

export type SimulationResultView =
  | (OrchestratorResult & { readonly simulationId: string; readonly kind: "proposal"; readonly createdAt: string })
  | (SimulateTransactionResult & { readonly kind: "dry_run"; readonly createdAt: string });

export interface SimulationListItem {
  readonly simulationId: string;
  readonly kind: SimulationKind;
  readonly status: SimulateTransactionResult["status"] | OrchestratorResult["status"];
  readonly createdAt: string;
}

export interface SimulationResultRuntime {
  /** Authenticated host context; never populated from MCP arguments. Only the owner's simulations are visible. */
  getContext(): Promise<HostContext> | HostContext;
  get(id: string): OrchestratorRunRecord | undefined;
  /** The user's runs, newest first. */
  list(userId: string, limit: number): readonly OrchestratorRunRecord[];
  /** True when an execution ticket exists for this run (it was proposed, not only simulated). */
  hasTicket(id: string, context: HostContext): boolean;
}

let runtime: SimulationResultRuntime | undefined;

/** Called by the trusted composition layer before the tool is used. */
export function configureSimulationResultRuntime(configured: SimulationResultRuntime): void {
  runtime = configured;
}

/** Test-only reset. */
export function resetSimulationResultRuntimeForTests(): void {
  runtime = undefined;
}

export async function simulationResult(
  input: SimulationResultInput,
): Promise<SimulationResultView | { readonly simulations: readonly SimulationListItem[] }> {
  const parsed = SimulationResultSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  if (!runtime) {
    throw new ToolError("INTERNAL_ERROR", "simulation_result is not configured on this server.", {
      cause: new Error("configureSimulationResultRuntime() was not called"),
    });
  }
  const current = runtime;
  const context = await current.getContext();

  if (parsed.data.simulationId === undefined) {
    const records = current.list(context.userId, parsed.data.limit ?? 5);
    return {
      simulations: records.slice(0, MAX_LIST).map((record) => {
        const view = toView(record, current.hasTicket(record.id, context));
        return { simulationId: record.id, kind: view.kind, status: view.status, createdAt: view.createdAt };
      }),
    };
  }

  const record = current.get(parsed.data.simulationId);
  // Another user's simulation answers exactly like a missing one.
  if (!record || record.userId !== context.userId) {
    throw new ToolError("SIMULATION_NOT_FOUND", "No such simulation for this user.");
  }
  return toView(record, current.hasTicket(record.id, context));
}

/** Only the stored model-facing result is used; the host-only record (real values) never leaves here. */
function toView(record: OrchestratorRunRecord, proposed: boolean): SimulationResultView {
  const createdAt = new Date(record.createdAt).toISOString();
  if (proposed) return { ...record.result, simulationId: record.id, kind: "proposal", createdAt };
  return { ...toSimulationView(record.result, record.id), kind: "dry_run", createdAt };
}
