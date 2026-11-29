// propose_transaction.ts
// An MCP tool that turns a model's transaction proposal into an execution run. The orchestrator checks and prepares
// it; the user approves and signs later in their own wallet. Nothing here approves, signs or sends.

import { randomUUID } from "node:crypto";
import { parseEther } from "viem";
import { z } from "zod";
import { CallAnnotationsSchema } from '../../domain/call-annotations.js';

import { recordPreparedRun, type ExecutionService } from "../../execution/index.js";
import type { HostContext, OrchestratorResult, OrchestratorRun, UnresolvedExecutionIntent } from "../../orchestrator/index.js";
import { ExecutionAccountSchema, ExecutionStepSchema, type ExecutionAccount } from "../../simulator/index.js";
import type { ToolContext } from "../define_tool.js";
import { ToolError, cancelled, invalidInput, throwIfAborted } from "../utils/errors.js";
import { getArtifact } from "../../contracts/store.js";

/** Reason stored on a ticket that was saved after the user had already stopped the run. */
export const RUN_CANCELLED_REASON = "run_cancelled";

// Values may be real (0x addresses, decimal strings) or saved placeholders; the trusted resolver
// replaces references, and the orchestrator validates the result strictly. Kinds and account types come from the
// intent schema, so a new step kind needs no change here.
const STEP_KINDS = ExecutionStepSchema.options.map((option) => option.shape.kind.value)
  .filter((kind) => kind !== 'contract_deploy' && kind !== 'contract_setup') as [string, ...string[]];
const ACCOUNT_TYPES = ExecutionAccountSchema.shape.type.options as [string, ...string[]];
const Value = z.string().trim().min(1).max(256);

const TransferStepSchema = z.object({
  kind: z.enum(STEP_KINDS).describe("native_transfer for plain ETH; erc20_transfer for transfer(address,uint256); contract_call for any other call (requires explicit policy enablement)."),
  to: Value.describe("Recipient (native_transfer) or token/contract address (other kinds): 0x address or a saved public-address placeholder."),
  value: Value.describe("Wei as a decimal string (\"0\" for token transfers), or a reference."),
  data: z.string().trim().max(20_000).optional().describe("Calldata as 0x-prefixed hex bytes. Supply for contract_call; omit for a plain native transfer."),
  call: CallAnnotationsSchema.optional().describe("Copy the builder's call annotations unchanged, including parameter_tags. Values are decoded from data for policy checks."),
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
  chainId: z.number().int().positive().safe().optional()
    .describe("The chain id. Omit when the app already knows the connected chain."),
  account: z.object({ type: z.enum(ACCOUNT_TYPES), address: Value }).strict().optional()
    .describe("The user's account. Omit when the app already knows the connected wallet."),
  steps: z.array(ProposedStepSchema).min(1).max(10)
    .describe("The steps to execute in order. Must not be empty."),
}).strict();

export type ProposeTransactionInput = z.infer<typeof ProposeTransactionSchema>;

export interface ProposeTransactionRuntime {
  readonly orchestrator: { prepare(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> };
  /** The calling user and session, from the server that hosts this tool (never the model). */
  getContext(): Promise<HostContext> | HostContext;
  /** The user's own account when the host knows it (e.g. the connected wallet). It wins over the model's. */
  getAccount?(): Promise<ExecutionAccount | undefined> | ExecutionAccount | undefined;
  /** The SIWE-verified chain when the host knows it. It wins over the model's. */
  getChainId?(): Promise<number | undefined> | number | undefined;
  /** Stores the run and, for awaiting_signature, its ticket. Must store both or throw. */
  record(input: { readonly run: OrchestratorRun; readonly raw: UnresolvedExecutionIntent; readonly context: HostContext }): Promise<void> | void;
  /** Request ids are made by the host so the model cannot reuse or collide them. */
  newRequestId?(): string;
  /**
   * Whether the user already stopped this run. Checked just before saving, so a run the user stopped during
   * simulation is still cancelled and never reaches awaiting_signature.
   */
  isCancelled?(context: HostContext): Promise<boolean> | boolean;
  /** Marks a saved ticket cancelled so the WebSocket and execution service decline it. */
  markCancelled?(ticketId: string, reason: string): Promise<void> | void;
}

let runtime: ProposeTransactionRuntime | undefined;

export function configureProposeTransactionRuntime(configured: ProposeTransactionRuntime): void {
  runtime = configured;
}

export function createProposeTransactionRuntime(options: {
  readonly execution: Pick<ExecutionService, "createTicket" | "markTicketCancelled">;
  readonly orchestrator: ProposeTransactionRuntime["orchestrator"];
  readonly getContext: ProposeTransactionRuntime["getContext"];
  readonly getAccount?: ProposeTransactionRuntime["getAccount"];
  readonly getChainId?: ProposeTransactionRuntime["getChainId"];
  /** config.execution.ticketTtlMs */
  readonly ticketTtlMs: number;
  readonly newRequestId?: () => string;
  readonly isCancelled?: ProposeTransactionRuntime["isCancelled"];
}): ProposeTransactionRuntime {
  return {
    orchestrator: options.orchestrator,
    getContext: options.getContext,
    ...(options.getAccount ? { getAccount: options.getAccount } : {}),
    ...(options.getChainId ? { getChainId: options.getChainId } : {}),
    ...(options.newRequestId ? { newRequestId: options.newRequestId } : {}),
    record: ({ run, raw, context }) => {
      recordPreparedRun({ run, raw, context, ttlMs: options.ticketTtlMs });
      if (run.result.status === "awaiting_signature" && run.result.ticketId) {
        options.execution.createTicket({
          ticketId: run.result.ticketId,
          run,
          raw,
          context,
          ttlMs: options.ticketTtlMs,
        });
      }
    },
    ...(options.isCancelled ? { isCancelled: options.isCancelled } : {}),
    ...(options.execution.markTicketCancelled ? { markCancelled: (id, r) => options.execution.markTicketCancelled(id, r) } : {}),
  };
}

/**
 * Turns validated model arguments into the intent the orchestrator checks. The host's account and chain win over
 * the model's, and the host makes the request id. Shared with simulate_transaction so both tools check the same intent.
 */
export async function buildProposedIntent(
  input: ProposeTransactionInput,
  host: Pick<ProposeTransactionRuntime, "getAccount" | "getChainId" | "newRequestId">,
  context?: HostContext,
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
    steps: input.steps.flatMap((step) => {
      if ("artifactId" in step) {
        return expandArtifact(step.artifactId, chainId, account.address, context);
      }
      const resolvedValue =
        typeof step.value === "string" && step.value.includes(".")
          ? (() => {
            try {
              return parseEther(step.value).toString();
            } catch {
              return step.value;
            }
          })()
          : step.value;
      return [{
        ...step,
        value: resolvedValue,
        data: step.data ?? "0x",
      }];
    }),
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
  // so the run row, the ticket and the cache stay consistent.
  throwIfAborted(ctx.signal);

  await current.record({ run, raw: intent, context });

  // A stop requested while the orchestrator was saving: mark the saved ticket cancelled so clients don't sign it.
  if (await current.isCancelled?.(context)) {
    if (run.result.ticketId) await current.markCancelled?.(run.result.ticketId, RUN_CANCELLED_REASON);
    throw cancelled();
  }

  return run.result;
}