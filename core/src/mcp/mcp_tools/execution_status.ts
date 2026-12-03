// mcp_tools/execution_status.ts
// Read-only: how far the user's wallet got with a proposed transaction. Status and counts only.

import { z } from "zod";

import { toExecutionStatus, type ExecutionService, type ExecutionStatus } from "../../execution/index.js";
import type { HostContext } from "../../orchestrator/index.js";
import { ToolError, invalidInput } from "../utils/errors.js";

export const ExecutionStatusSchema = z.object({
  ticketId: z.string().trim().min(1).max(128).describe("The ticketId of a published batch (from the simulate_transaction review result or propose_transaction)."),
}).strict();

export type ExecutionStatusInput = z.infer<typeof ExecutionStatusSchema>;

export interface ExecutionStatusRuntime {
  readonly service: Pick<ExecutionService, "getTicket">;
  /** Authenticated host context; never populated from MCP arguments. Only the owner's tickets are visible. */
  getContext(): Promise<HostContext> | HostContext;
}

let runtime: ExecutionStatusRuntime | undefined;

/** Called by the trusted composition layer before the tool is used. */
export function configureExecutionStatusRuntime(configured: ExecutionStatusRuntime): void {
  runtime = configured;
}

/** Test-only reset. */
export function resetExecutionStatusRuntimeForTests(): void {
  runtime = undefined;
}

export async function executionStatus(input: ExecutionStatusInput): Promise<ExecutionStatus> {
  const parsed = ExecutionStatusSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  if (!runtime) {
    throw new ToolError("INTERNAL_ERROR", "execution_status is not configured on this server.", {
      cause: new Error("configureExecutionStatusRuntime() was not called"),
    });
  }
  const response = runtime.service.getTicket(parsed.data.ticketId, await runtime.getContext());
  if (!response.ok) throw new ToolError("TICKET_NOT_FOUND", "No such transaction proposal for this user.");
  return toExecutionStatus(response.ticket);
}
