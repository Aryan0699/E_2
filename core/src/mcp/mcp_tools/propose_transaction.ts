// mcp_tools/propose_transaction.ts
// MCP adapter for Orchestrator.prepare(): the model proposes a transaction; the access layer checks and simulates
// it; the user approves and signs later in their own wallet. Nothing here approves, signs or sends.

import { randomUUID } from "node:crypto";
import { z } from "zod";

import { recordPreparedRun } from "../../execution/index.js";
import type { HostContext, OrchestratorResult, OrchestratorRun, UnresolvedExecutionIntent } from "../../orchestrator/index.js";
import { ExecutionAccountSchema, ExecutionStepSchema, type ExecutionAccount } from "../../simulator/index.js";
import { ToolError, invalidInput } from "../utils/errors.js";

// Values may be real (0x addresses, decimal strings) or references such as <Resolved1>; the trusted resolver
// replaces references, and the orchestrator validates the result strictly. Kinds and account types come from the
// intent schema, so a new step kind needs no change here.
const STEP_KINDS = ExecutionStepSchema.options.map((option) => option.shape.kind.value) as [string, ...string[]];
const ACCOUNT_TYPES = ExecutionAccountSchema.shape.type.options as [string, ...string[]];
const Value = z.string().trim().min(1).max(256);

const ProposedStepSchema = z.object({
  kind: z.enum(STEP_KINDS),
  to: Value.describe("Recipient (native_transfer) or token/contract address (other kinds): 0x address or a <ResolvedN> reference."),
  value: Value.describe("Wei as a decimal string (\"0\" for token transfers), or a reference."),
  data: z.string().trim().max(20_000).optional().describe("Calldata (0x...). Omit for a plain native transfer."),
  gas: Value.optional(),
  nonce: Value.optional(),
  fees: z.object({ maxFeePerGas: Value, maxPriorityFeePerGas: Value }).strict().optional(),
}).strict();

export const ProposeTransactionSchema = z.object({
  chainId: z.number().int().positive().safe(),
  account: z.object({ type: z.enum(ACCOUNT_TYPES), address: Value }).strict().optional()
    .describe("The user's account. Omit when the app already knows the connected wallet."),
  steps: z.array(ProposedStepSchema).min(1).max(10)
    .describe("Transactions in the order they must happen; each runs on top of the previous ones."),
}).strict();

export type ProposeTransactionInput = z.infer<typeof ProposeTransactionSchema>;

export interface ProposeTransactionRuntime {
  readonly orchestrator: { prepare(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> };
  /** Authenticated host context; never populated from MCP arguments. */
  getContext(): Promise<HostContext> | HostContext;
  /** The user's own account when the host knows it (e.g. the connected wallet). It wins over the model's. */
  getAccount?(): Promise<ExecutionAccount | undefined> | ExecutionAccount | undefined;
  /** Stores the run and, for awaiting_signature, its ticket. Must store both or throw. */
  record(input: { readonly run: OrchestratorRun; readonly raw: UnresolvedExecutionIntent; readonly context: HostContext }): Promise<void> | void;
  /** Request ids are made by the host so the model cannot reuse or collide them. */
  newRequestId?(): string;
}

let runtime: ProposeTransactionRuntime | undefined;

/** Called by the trusted composition layer before the tool is used. */
export function configureProposeTransactionRuntime(configured: ProposeTransactionRuntime): void {
  runtime = configured;
}

/** Test-only reset. */
export function resetProposeTransactionRuntimeForTests(): void {
  runtime = undefined;
}

/** The usual runtime: records with recordPreparedRun (orchestrator_runs + execution_tickets, one transaction). */
export function createProposeTransactionRuntime(options: {
  readonly orchestrator: ProposeTransactionRuntime["orchestrator"];
  readonly getContext: ProposeTransactionRuntime["getContext"];
  readonly getAccount?: ProposeTransactionRuntime["getAccount"];
  /** config.execution.ticketTtlMs */
  readonly ticketTtlMs: number;
  readonly newRequestId?: () => string;
}): ProposeTransactionRuntime {
  return {
    orchestrator: options.orchestrator,
    getContext: options.getContext,
    ...(options.getAccount ? { getAccount: options.getAccount } : {}),
    ...(options.newRequestId ? { newRequestId: options.newRequestId } : {}),
    record: ({ run, raw, context }) => {
      recordPreparedRun({ run, raw, context, ttlMs: options.ticketTtlMs });
    },
  };
}

/**
 * Returns the orchestrator's model-facing result as is: statuses, codes and counts only. On `awaiting_signature` it
 * holds the ticketId; approval and signing then happen in the user's app, never through a tool.
 */
export async function proposeTransaction(input: ProposeTransactionInput): Promise<OrchestratorResult> {
  const parsed = ProposeTransactionSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);

  if (!runtime) {
    throw new ToolError("INTERNAL_ERROR", "propose_transaction is not configured on this server.", {
      cause: new Error("configureProposeTransactionRuntime() was not called"),
    });
  }
  const current = runtime;

  const context = await current.getContext();
  const account = (await current.getAccount?.()) ?? parsed.data.account;
  if (!account) {
    throw new ToolError("INVALID_INPUT", "No account to send from.", {
      details: [{ field: "account", issue: "required when the app has no connected wallet" }],
      hint: "Ask the user which of their accounts to use, or to connect their wallet. Do not guess an address.",
    });
  }

  const intent: UnresolvedExecutionIntent = {
    version: "1",
    requestId: current.newRequestId?.() ?? `req-${randomUUID()}`,
    chainId: parsed.data.chainId,
    account,
    steps: parsed.data.steps.map((step) => ({ ...step, data: step.data ?? "0x" })),
  };

  const run = await current.orchestrator.prepare(intent, context);
  try {
    await current.record({ run, raw: intent, context });
  } catch (error) {
    throw new ToolError("RUN_NOT_SAVED", "The checks finished but could not be saved; nothing can be approved.", {
      cause: error,
    });
  }
  return run.result;
}
