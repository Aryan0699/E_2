// mcp_tools/execution_transactions.ts
// Read-only: one row per transaction of an execution (execution_trxn_reference -> trxn_status), in the model's view.
// The owner's app shows the full rows (hashes, gas fees, balances); the model gets statuses and codes only.

import { z } from "zod";

import { toExecutionStatus, type ExecutionService, type ExecutionStatus } from "../../execution/index.js";
import { safeReasonCode, type HostContext } from "../../orchestrator/index.js";
import { ToolError, invalidInput } from "../utils/errors.js";

export const ExecutionTransactionsSchema = z.object({
  ticketId: z.string().trim().min(1).max(128).describe("The ticketId of a published batch (from the simulate_transaction review result or propose_transaction)."),
}).strict();

export type ExecutionTransactionsInput = z.infer<typeof ExecutionTransactionsSchema>;

/**
 * not_sent: the user's wallet has not sent this step yet. submitted: sent, waiting for the chain.
 * confirmed / reverted: final on chain. mismatch: the wallet sent something other than what was checked.
 */
export type TransactionState = "not_sent" | "awaiting_wallet" | "skipped" | "failed" | "submitted" | "confirmed" | "reverted" | "mismatch" | "unknown";

export interface ExecutionTransactionView {
  readonly stepIndex: number;
  readonly status: TransactionState;
  readonly reasonCode: string | null;
}

export interface ExecutionTransactionsResult extends ExecutionStatus {
  /** Every step of the ticket, in order, including those not sent yet. */
  readonly transactions: readonly ExecutionTransactionView[];
}

export interface ExecutionTransactionsRuntime {
  readonly service: Pick<ExecutionService, "getTicket">;
  /** Authenticated host context; never populated from MCP arguments. Only the owner's tickets are visible. */
  getContext(): Promise<HostContext> | HostContext;
}

const KNOWN: ReadonlySet<string> = new Set(["awaiting_wallet", "skipped", "failed", "submitted", "confirmed", "reverted", "mismatch"]);

let runtime: ExecutionTransactionsRuntime | undefined;

/** Called by the trusted composition layer before the tool is used. */
export function configureExecutionTransactionsRuntime(configured: ExecutionTransactionsRuntime): void {
  runtime = configured;
}

/** Test-only reset. */
export function resetExecutionTransactionsRuntimeForTests(): void {
  runtime = undefined;
}

export async function executionTransactions(input: ExecutionTransactionsInput): Promise<ExecutionTransactionsResult> {
  const parsed = ExecutionTransactionsSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  if (!runtime) {
    throw new ToolError("INTERNAL_ERROR", "execution_transactions is not configured on this server.", {
      cause: new Error("configureExecutionTransactionsRuntime() was not called"),
    });
  }
  const response = runtime.service.getTicket(parsed.data.ticketId, await runtime.getContext());
  if (!response.ok) throw new ToolError("TICKET_NOT_FOUND", "No such transaction proposal for this user.");

  const byStep = new Map(response.steps.map((step) => [step.stepIndex, step]));
  const stepCount = response.ticket.stepCount;
  const transactions: ExecutionTransactionView[] = [];
  for (let stepIndex = 1; stepIndex <= stepCount; stepIndex += 1) {
    const step = byStep.get(stepIndex);
    // Hashes, block numbers, nonces, gas and balances stay with the host: statuses and codes only.
    transactions.push({
      stepIndex,
      status: step === undefined ? "not_sent" : KNOWN.has(step.status) ? (step.status as TransactionState) : "unknown",
      reasonCode: step?.reasonCode == null ? null : safeReasonCode(step.reasonCode),
    });
  }
  return { ...toExecutionStatus(response.ticket), transactions };
}
