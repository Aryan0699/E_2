// mcp_tools/simulate_transaction.ts
// Dry run of Orchestrator.prepare(): the same policy checks and private-fork simulation as propose_transaction, but
// nothing is handed to the user's wallet. The run is stored in simulation_results; no execution ticket is created,
// so this tool alone never makes a signable request. The trusted chat host may publish this exact stored
// result later, only after intent review approves a send request.

import { z } from "zod";

import type { HostContext, OrchestratorResult, OrchestratorRun, UnresolvedExecutionIntent } from "../../orchestrator/index.js";
import { saveSimulationResult } from "../../repositories/orchestrator-runs/index.js";
import type { ExecutionAccount } from "../../simulator/index.js";
import type { ToolContext } from "../define_tool.js";
import { ToolError, invalidInput, throwIfAborted } from "../utils/errors.js";
import { ProposeTransactionSchema, buildProposedIntent } from "./propose_transaction.js";

/** Same arguments as propose_transaction, so a passing simulation can be proposed unchanged. */
export const SimulateTransactionSchema = ProposeTransactionSchema;
export type SimulateTransactionInput = z.infer<typeof SimulateTransactionSchema>;

/**
 * The model's view of a dry run. `awaiting_signature` becomes `simulation_passed` and carries a simulationId
 * instead of a ticketId: there is no ticket, and a ticketId here would invite the model to track a proposal that
 * does not exist. Every other status is the orchestrator's result as is (codes only), plus the simulationId.
 */
export type SimulateTransactionResult =
  | {
    readonly status: "simulation_passed";
    readonly simulationId: string;
    readonly requestId: string;
    readonly stepCount: number;
    readonly droppedSteps: Extract<OrchestratorResult, { status: "awaiting_signature" }>["droppedSteps"];
    readonly simulation: Extract<OrchestratorResult, { status: "awaiting_signature" }>["simulation"];
  }
  | (Exclude<OrchestratorResult, { status: "awaiting_signature" }> & { readonly simulationId: string });

export interface SimulateTransactionRuntime {
  readonly orchestrator: { prepare(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> };
  /** Authenticated host context; never populated from MCP arguments. */
  getContext(): Promise<HostContext> | HostContext;
  /** The user's own account when the host knows it. It wins over the model's. */
  getAccount?(): Promise<ExecutionAccount | undefined> | ExecutionAccount | undefined;
  /** The SIWE-verified chain when the host knows it. It wins over the model's. */
  getChainId?(): Promise<number | undefined> | number | undefined;
  /** Stores the run in simulation_results only. Returns the simulationId. */
  save(input: { readonly run: OrchestratorRun; readonly raw: UnresolvedExecutionIntent; readonly context: HostContext }): Promise<string> | string;
  newRequestId?(): string;
}

let runtime: SimulateTransactionRuntime | undefined;

/** Called by the trusted composition layer before the tool is used. */
export function configureSimulateTransactionRuntime(configured: SimulateTransactionRuntime): void {
  runtime = configured;
}

/** Test-only reset. */
export function resetSimulateTransactionRuntimeForTests(): void {
  runtime = undefined;
}

/** The usual runtime: saves to simulation_results and nothing else. */
export function createSimulateTransactionRuntime(options: {
  readonly orchestrator: SimulateTransactionRuntime["orchestrator"];
  readonly getContext: SimulateTransactionRuntime["getContext"];
  readonly getAccount?: SimulateTransactionRuntime["getAccount"];
  readonly getChainId?: SimulateTransactionRuntime["getChainId"];
  readonly newRequestId?: () => string;
}): SimulateTransactionRuntime {
  return {
    orchestrator: options.orchestrator,
    getContext: options.getContext,
    ...(options.getAccount ? { getAccount: options.getAccount } : {}),
    ...(options.getChainId ? { getChainId: options.getChainId } : {}),
    ...(options.newRequestId ? { newRequestId: options.newRequestId } : {}),
    save: ({ run, raw, context }) => saveSimulationResult({ run, raw, context }),
  };
}

/** Maps a stored or fresh orchestrator result to the dry-run view (see SimulateTransactionResult). */
export function toSimulationView(result: OrchestratorResult, simulationId: string): SimulateTransactionResult {
  if (result.status === "awaiting_signature") {
    return {
      status: "simulation_passed",
      simulationId,
      requestId: result.requestId,
      stepCount: result.stepCount,
      droppedSteps: result.droppedSteps,
      simulation: result.simulation,
    };
  }
  return { ...result, simulationId };
}

export async function simulateTransaction(
  input: SimulateTransactionInput,
  ctx: ToolContext = {},
): Promise<SimulateTransactionResult> {
  const parsed = SimulateTransactionSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  if (!runtime) {
    throw new ToolError("INTERNAL_ERROR", "simulate_transaction is not configured on this server.", {
      cause: new Error("configureSimulateTransactionRuntime() was not called"),
    });
  }
  const current = runtime;

  const context = await current.getContext();
  const intent = await buildProposedIntent(parsed.data, current, context);
  const run = await current.orchestrator.prepare(intent, context);
  // A stop during the checks saves nothing. Saving is a single insert, so it is never left half done.
  throwIfAborted(ctx.signal);

  let simulationId: string;
  try {
    simulationId = await current.save({ run, raw: intent, context });
  } catch (error) {
    throw new ToolError("RUN_NOT_SAVED", "The simulation finished but could not be saved.", { cause: error });
  }
  return toSimulationView(run.result, simulationId);
}
