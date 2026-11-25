// mcp_tools/simulate_transaction.ts
// Simulates the whole batch once and records a wallet ticket for a passing send.

import { randomUUID } from "node:crypto";
import { parseEther } from "viem";
import { z } from "zod";

import type { HostContext, OrchestratorResult, OrchestratorRun, UnresolvedExecutionIntent } from "../../orchestrator/index.js";
import { buildSimulationDigest, type SimulationDigest } from "../../orchestrator/simulation-digest.js";
import { saveSimulationResult } from "../../repositories/orchestrator-runs/index.js";
import { ExecutionAccountSchema, ExecutionStepSchema, type ExecutionAccount } from "../../simulator/index.js";
import type { RecordPreparedRunInput } from "../../execution/record-prepared-run.js";
import type { ToolContext } from "../define_tool.js";
import { currentCallHost, type CallHost } from "../host_context.js";
import { hasDraftScope, type TransactionDraftStore } from "../transaction-drafts.js";
import { ToolError, invalidInput, throwIfAborted } from "../utils/errors.js";

// Values may be real (0x addresses, decimal strings) or references such as <Resolved1>; the trusted resolver
// replaces references, and the orchestrator validates the result strictly. Kinds and account types come from the
// intent schema, so a new step kind needs no change here.
const STEP_KINDS = ExecutionStepSchema.options.map((option) => option.shape.kind.value) as [string, ...string[]];
const ACCOUNT_TYPES = ExecutionAccountSchema.shape.type.options as [string, ...string[]];
const Value = z.string().trim().min(1).max(256);

const TransactionStepSchema = z.object({
  kind: z.enum(STEP_KINDS),
  to: Value.describe("Recipient (native_transfer) or token/contract address (other kinds): 0x address or a <ResolvedN> reference."),
  value: Value.describe("Wei as a decimal string (\"0\" for token transfers), or a reference."),
  data: z.string().trim().max(20_000).optional().describe("Calldata (0x...). Omit for a plain native transfer."),
  // No gas, nonce or fees: the model cannot know them (a guessed 21000 gas made transfers to accounts with code run
  // out of gas). The simulator and the user's wallet set them; .strict() rejects them if sent.
}).strict();

const TransactionIntentSchema = z.object({
  chainId: z.number().int().positive().safe().optional()
    .describe("The chain id. Omit when the app already knows the connected chain."),
  account: z.object({ type: z.enum(ACCOUNT_TYPES), address: Value }).strict().optional()
    .describe("The user's account. Omit when the app already knows the connected wallet."),
  steps: z.array(TransactionStepSchema).min(1).max(10)
    .describe("Transactions in the order they must happen; each runs on top of the previous ones."),
}).strict();

type TransactionIntentInput = z.infer<typeof TransactionIntentSchema>;

/** What the host knows better than the model. Each wins over the model's value when present. */
interface TransactionIntentHost {
  /** The user's own account when the host knows it (e.g. the connected wallet). */
  getAccount?(): Promise<ExecutionAccount | undefined> | ExecutionAccount | undefined;
  /** The SIWE-verified chain when the host knows it. */
  getChainId?(): Promise<number | undefined> | number | undefined;
  /** Request ids are made by the host so the model cannot reuse or collide them. */
  newRequestId?(): string;
}

export const SimulateTransactionSchema = TransactionIntentSchema.extend({
  steps: TransactionIntentSchema.shape.steps.optional(),
  draftId: z.string().uuid().optional().describe("The draftId returned by build_txn for this turn. Use it by itself."),
});
export type SimulateTransactionInput = z.infer<typeof SimulateTransactionSchema>;

export type SimulateTransactionResult =
  | (Pick<Extract<OrchestratorResult, { status: "awaiting_signature" }>, "requestId" | "stepCount" | "simulation" | "droppedSteps"> & {
      readonly status: "simulation_passed";
      readonly simulationId: string;
      readonly ticketId?: string;
      readonly ticketCreated?: true;
      readonly promotionError?: string;
    })
  | (Exclude<OrchestratorResult, { status: "awaiting_signature" }> & {
      readonly simulationId: string;
      readonly simulation?: SimulationDigest;
    });

type PreparedRun = Pick<RecordPreparedRunInput, "run" | "raw" | "context">;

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
  claimTurn?(host: CallHost): void;
  record?(input: PreparedRun): { readonly runId: string; readonly ticket?: { readonly id: string } };
  cancelTicket?(ticketId: string, context: HostContext): void;
  drafts?: TransactionDraftStore;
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

/** The usual runtime: saves the simulation, with an optional ticket recorder for chat sends. */
export function createSimulateTransactionRuntime(options: {
  readonly orchestrator: SimulateTransactionRuntime["orchestrator"];
  readonly getContext: SimulateTransactionRuntime["getContext"];
  readonly getAccount?: SimulateTransactionRuntime["getAccount"];
  readonly getChainId?: SimulateTransactionRuntime["getChainId"];
  readonly newRequestId?: () => string;
  readonly drafts?: TransactionDraftStore;
  readonly claimTurn?: SimulateTransactionRuntime['claimTurn'];
  readonly record?: SimulateTransactionRuntime['record'];
  readonly cancelTicket?: SimulateTransactionRuntime['cancelTicket'];
}): SimulateTransactionRuntime {
  return {
    orchestrator: options.orchestrator,
    getContext: options.getContext,
    ...(options.getAccount ? { getAccount: options.getAccount } : {}),
    ...(options.getChainId ? { getChainId: options.getChainId } : {}),
    ...(options.newRequestId ? { newRequestId: options.newRequestId } : {}),
    ...(options.drafts ? { drafts: options.drafts } : {}),
    ...(options.claimTurn ? { claimTurn: options.claimTurn } : {}),
    ...(options.record ? { record: options.record } : {}),
    ...(options.cancelTicket ? { cancelTicket: options.cancelTicket } : {}),
    save: ({ run, raw, context }) => saveSimulationResult({ run, raw, context }),
  };
}

/** Maps a stored or fresh orchestrator result to the dry-run view (see SimulateTransactionResult). */
function toSimulationView(run: OrchestratorRun, simulationId: string): SimulateTransactionResult {
  const { result } = run;
  if (result.status === "awaiting_signature") {
    return {
      status: "simulation_passed",
      simulationId,
      requestId: result.requestId,
      stepCount: result.stepCount,
      simulation: result.simulation,
      droppedSteps: result.droppedSteps,
    };
  }
  if (result.status === "simulation_failed") {
    const report = run.hostOnly.steps.at(-1)?.report;
    const simulation = report && buildSimulationDigest([report]);
    if (simulation) return { ...result, simulationId, simulation };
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

  const { draftId, account, chainId, steps } = parsed.data;
  const host = currentCallHost();
  if (draftId && (account !== undefined || chainId !== undefined || steps !== undefined)) {
    throw new ToolError("INVALID_INPUT", "Use draftId by itself, or supply inline steps without a draftId.");
  }
  if (!draftId && steps?.length === 1 && steps[0]?.kind === "native_transfer" && hasDraftScope(host)) {
    throw new ToolError("INVALID_INPUT", "Call build_txn first and use its draftId for a single native ETH transfer in chat.");
  }
  const draftSteps = draftId ? current.drafts?.load(draftId, host) : undefined;
  if (draftId && !draftSteps) throw new ToolError("DRAFT_NOT_FOUND", "No active transaction draft with that ID for this turn.");
  const intentInput = TransactionIntentSchema.safeParse(draftId ? { steps: draftSteps } : { account, chainId, steps });
  if (!intentInput.success) throw invalidInput(intentInput.error);
  if (host?.expectedTransactionSteps !== undefined && intentInput.data.steps.length !== host.expectedTransactionSteps) {
    throw new ToolError("INCOMPLETE_TRANSACTION_BATCH", "The submitted transactions do not match the planned batch size.");
  }
  const context = await current.getContext();
  const intent = await buildTransactionIntent(intentInput.data, current);
  throwIfAborted(ctx.signal);
  if (host?.turnId) current.claimTurn?.(host);
  const run = await current.orchestrator.prepare(intent, context);
  // A stop during the checks saves nothing. The result and any ticket are saved atomically.
  throwIfAborted(ctx.signal);

  const prepared = { run, raw: intent, context };
  const send = host?.transactionMode === "send" && host.turnId;
  let promotionError: string | undefined;
  if (send && run.result.status === "awaiting_signature") {
    if (!host.walletAddress || !host.walletChainId ||
        run.hostOnly.handoff?.account.address.toLowerCase() !== host.walletAddress.toLowerCase() ||
        run.hostOnly.handoff.chainId !== host.walletChainId) {
      promotionError = "wallet_mismatch";
    } else if (run.result.stepCount !== intentInput.data.steps.length || run.result.droppedSteps.length > 0 ||
        !run.result.simulation.allSucceeded) {
      promotionError = "incomplete_transaction_batch";
    } else if (current.record) {
      try {
        const saved = current.record(prepared);
        const view = toSimulationView(run, saved.runId);
        if (saved.ticket) {
          const ticketId = saved.ticket.id;
          if (ctx.signal?.aborted) current.cancelTicket?.(ticketId, context);
          throwIfAborted(ctx.signal);
          if (view.status === "simulation_passed") return { ...view, ticketId, ticketCreated: true };
        }
        if (view.status === "simulation_passed") return { ...view, promotionError: "ticket_not_saved" };
      } catch (error) {
        throwIfAborted(ctx.signal);
        throw new ToolError("RUN_NOT_SAVED", "The simulation and wallet ticket could not be saved.", { cause: error });
      }
    } else {
      promotionError = "promotion_unavailable";
    }
  }

  try {
    const simulationId = await current.save(prepared);
    const view = toSimulationView(run, simulationId);
    throwIfAborted(ctx.signal);
    return view.status === "simulation_passed" && promotionError ? { ...view, promotionError } : view;
  } catch (error) {
    throwIfAborted(ctx.signal);
    throw new ToolError("RUN_NOT_SAVED", "The simulation finished but could not be saved.", { cause: error });
  }
}

/** Turns validated model arguments into the intent the orchestrator checks. */
async function buildTransactionIntent(
  input: TransactionIntentInput,
  host: TransactionIntentHost,
): Promise<UnresolvedExecutionIntent> {
  const account = (await host.getAccount?.()) ?? input.account;
  const chainId = (await host.getChainId?.()) ?? input.chainId;
  if (!account) {
    throw new ToolError("INVALID_INPUT", "No account to send from.", {
      details: [{ field: "account", issue: "required when the app has no connected wallet" }],
      hint: "Ask the user which of their accounts to use, or to connect their wallet. Do not guess an address.",
    });
  }
  if (!chainId) {
    throw new ToolError("INVALID_INPUT", "No chain id specified.", {
      details: [{ field: "chainId", issue: "required when the app has no connected chain" }],
      hint: "Ask the user which chain to use, or connect your wallet. Do not guess a chain.",
    });
  }
  return {
    version: "1",
    requestId: host.newRequestId?.() ?? `req-${randomUUID()}`,
    chainId,
    account,
    steps: input.steps.map((step) => ({
      ...step,
      value:
        typeof step.value === "string" && step.value.includes(".")
          ? (() => {
              try {
                return parseEther(step.value).toString();
              } catch {
                return step.value;
              }
            })()
          : step.value,
      data: step.data ?? "0x",
    })),
  };
}
