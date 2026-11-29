// mcp_tools/propose_transaction.ts
// MCP adapter for Orchestrator.prepare(): the model proposes a transaction; the access layer checks and simulates
// it; the user approves and signs later in their own wallet. Nothing here approves, signs or sends.

import { randomUUID } from "node:crypto";
import { z } from "zod";

import { recordPreparedRun, type ExecutionService } from "../../execution/index.js";
import type { HostContext, OrchestratorResult, OrchestratorRun, UnresolvedExecutionIntent } from "../../orchestrator/index.js";
import { ExecutionAccountSchema, ExecutionStepSchema, type ExecutionAccount } from "../../simulator/index.js";
import type { ToolContext } from "../define_tool.js";
import { ToolError, cancelled, invalidInput, throwIfAborted } from "../utils/errors.js";
import { getArtifact } from "../../contracts/store.js";

/** Reason stored on a ticket that was saved after the user had already stopped the run. */
export const RUN_CANCELLED_REASON = "run_cancelled";

// Values may be real (0x addresses, decimal strings) or references such as <Resolved1>; the trusted resolver
// replaces references, and the orchestrator validates the result strictly. Kinds and account types come from the
// intent schema, so a new step kind needs no change here.
// Contract kinds are excluded: their data is never taken from the model, only expanded from a stored artifact.
const STEP_KINDS = ExecutionStepSchema.options.map((option) => option.shape.kind.value)
  .filter((kind) => kind !== 'contract_deploy' && kind !== 'contract_setup') as [string, ...string[]];
const ACCOUNT_TYPES = ExecutionAccountSchema.shape.type.options as [string, ...string[]];
const Value = z.string().trim().min(1).max(256);

const TransferStepSchema = z.object({
  kind: z.enum(STEP_KINDS),
  to: Value.describe("Recipient (native_transfer) or token/contract address (other kinds): 0x address or a <ResolvedN> reference."),
  value: Value.describe("Wei as a decimal string (\"0\" for token transfers), or a reference."),
  data: z.string().trim().max(20_000).optional().describe("Calldata (0x...). Omit for a plain native transfer."),
  gas: Value.optional(),
  nonce: Value.optional(),
  fees: z.object({ maxFeePerGas: Value, maxPriorityFeePerGas: Value }).strict().optional(),
}).strict();

/** Deploys a contract built by build_standard_contract / build_custom_contract: the server expands it into the artifact's exact steps. */
const DeployStepSchema = z.object({
  kind: z.literal("contract_deploy"),
  artifactId: z.string().regex(/^ctr-[0-9a-f-]{36}$/).describe("The artifactId returned by the contract tool."),
}).strict();

const ProposedStepSchema = z.union([DeployStepSchema, TransferStepSchema]);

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
  /**
   * Voids a ticket that was saved after the call was cancelled, so it can never be signed. Must throw if the ticket
   * could not be voided. Without it, a ticket saved after a stop stays signable.
   */
  cancelTicket?(ticketId: string, context: HostContext): Promise<void> | void;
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
  /** Used to reject a ticket saved after the call was cancelled. */
  readonly execution?: Pick<ExecutionService, "reject">;
}): ProposeTransactionRuntime {
  const { execution } = options;
  return {
    orchestrator: options.orchestrator,
    getContext: options.getContext,
    ...(options.getAccount ? { getAccount: options.getAccount } : {}),
    ...(options.newRequestId ? { newRequestId: options.newRequestId } : {}),
    record: ({ run, raw, context }) => {
      recordPreparedRun({ run, raw, context, ttlMs: options.ticketTtlMs });
    },
    ...(execution
      ? {
          cancelTicket: (ticketId: string, context: HostContext) => {
            const response = execution.reject(ticketId, { reasonCode: RUN_CANCELLED_REASON }, context);
            if (!response.ok) throw new Error(`Could not void ticket ${ticketId}: ${response.code}`);
          },
        }
      : {}),
  };
}

/**
 * Turns validated model arguments into the intent the orchestrator checks. The host's account wins over the model's
 * and the host makes the request id. Shared with simulate_transaction so both tools check exactly the same intent.
 */
export async function buildProposedIntent(
  input: ProposeTransactionInput,
  host: Pick<ProposeTransactionRuntime, "getAccount" | "newRequestId">,
  context?: HostContext,
): Promise<UnresolvedExecutionIntent> {
  const account = (await host.getAccount?.()) ?? input.account;
  if (!account) {
    throw new ToolError("INVALID_INPUT", "No account to send from.", {
      details: [{ field: "account", issue: "required when the app has no connected wallet" }],
      hint: "Ask the user which of their accounts to use, or to connect their wallet. Do not guess an address.",
    });
  }
  return {
    version: "1",
    requestId: host.newRequestId?.() ?? `req-${randomUUID()}`,
    chainId: input.chainId,
    account,
    steps: input.steps.flatMap((step) =>
      "artifactId" in step
        ? expandArtifact(step.artifactId, input.chainId, account.address, context)
        : [{ ...step, data: step.data ?? "0x" }]),
  };
}

/** The stored plan's exact steps. Only the owner's artifact, for the same chain and the same wallet. */
function expandArtifact(artifactId: string, chainId: number, account: string, context: HostContext | undefined) {
  const artifact = context ? getArtifact(artifactId, context.userId) : null;
  if (!artifact) throw new ToolError("INVALID_INPUT", "Unknown contract artifact.", { hint: "Use the artifactId returned by the contract tool in this chat." });
  if (artifact.chainId !== chainId) throw new ToolError("INVALID_INPUT", "The contract was built for a different chain.");
  if (artifact.ownerAddress.toLowerCase() !== account.toLowerCase()) {
    throw new ToolError("INVALID_INPUT", "The contract was built for a different wallet; build it again.");
  }
  return artifact.steps.map((s) => ({ kind: s.kind, to: s.to, value: "0", data: s.data }));
}

/**
 * Returns the orchestrator's model-facing result as is: statuses, codes and counts only. On `awaiting_signature` it
 * holds the ticketId; approval and signing then happen in the user's app, never through a tool.
 */
export async function proposeTransaction(
  input: ProposeTransactionInput,
  ctx: ToolContext = {},
): Promise<OrchestratorResult> {
  const parsed = ProposeTransactionSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);

  if (!runtime) {
    throw new ToolError("INTERNAL_ERROR", "propose_transaction is not configured on this server.", {
      cause: new Error("configureProposeTransactionRuntime() was not called"),
    });
  }
  const current = runtime;

  const context = await current.getContext();
  const intent = await buildProposedIntent(parsed.data, current, context);

  const run = await current.orchestrator.prepare(intent, context);
  // Last point to stop: a stop during the checks saves nothing. Once saving starts it runs to the end
  // (one transaction), so a ticket is either fully stored or not at all.
  throwIfAborted(ctx.signal);
  try {
    await current.record({ run, raw: intent, context });
  } catch (error) {
    throw new ToolError("RUN_NOT_SAVED", "The checks finished but could not be saved; nothing can be approved.", {
      cause: error,
    });
  }

  // Stopped while saving: the caller will be told CANCELLED, so the ticket must not stay signable.
  if (ctx.signal?.aborted && run.result.status === "awaiting_signature") {
    const { ticketId } = run.result;
    try {
      await current.cancelTicket?.(ticketId, context);
    } catch (error) {
      console.error(JSON.stringify({ level: "error", event: "cancelled_ticket_not_voided", ticketId, error: String(error) }));
    }
    throw cancelled(ctx.signal.reason);
  }
  return run.result;
}
