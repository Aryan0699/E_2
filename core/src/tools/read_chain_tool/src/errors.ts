// errors.ts
//
// read_chain errors, mapped onto the shared MCP error schema
// (core/src/mcp/utils/errors.ts). That catalog is the single source of truth:
// code, category and retryable always come from it, so every tool on the server
// reports failures the same way.
//
// Two levels:
// - reason: our precise internal cause (e.g. RPC_TIMEOUT). Used in logs and tests.
// - code:   the shared MCP code it maps to (e.g. REFERENCE_LOOKUP_FAILED). What the LLM sees.
//
// Rules:
// - The public message is fixed per reason. Raw provider / viem text is NEVER
//   put in it: it contains RPC URLs (which may embed API keys) and request bodies.
// - The original error is kept as a private cause for server-side logs only.
// - Unknown failures become INTERNAL_ERROR, not an RPC error.

import { ZodError } from "zod";
import {
  BaseError,
  BlockNotFoundError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  HttpRequestError,
  LimitExceededRpcError,
  RpcError,
  RpcRequestError,
  TimeoutError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  WebSocketRequestError,
} from "viem";
import { ToolError, type ErrorCode, type ErrorDetail } from "../../../mcp/utils/errors.js";

export type { ErrorDetail, ToolErrorPayload } from "../../../mcp/utils/errors.js";

// reason -> shared MCP code, plus our safe message and (where the shared default
// hint does not fit a chain read) a hint override.
export const READ_ERRORS = {
  INVALID_INPUT: {
    code: "INVALID_INPUT",
    message: "Invalid arguments.",
  },
  INVALID_BLOCK_RANGE: {
    code: "INVALID_INPUT",
    message: "to_block must be greater than or equal to from_block.",
  },
  UNSUPPORTED_CHAIN: {
    code: "INVALID_INPUT",
    message: "This chain_id is not supported.",
  },
  CONTRACT_CALL_FAILED: {
    code: "INVALID_INPUT",
    message: "The contract call reverted or returned no data.",
    hint:
      "Check that the address is a contract on this chain_id and that the ABI, " +
      "function_name and args match it. Do not retry with the same arguments.",
  },
  HISTORICAL_STATE_UNAVAILABLE: {
    code: "INVALID_INPUT",
    message: "State for the requested block is not available from the RPC provider.",
    hint:
      "The RPC node does not keep state for that block (an archive node is needed). " +
      "Call again with a recent block or block_reference \"finalized\"/\"latest\", " +
      "or tell the user historical data is unavailable.",
  },
  TX_NOT_FOUND: {
    code: "REFERENCE_NOT_FOUND",
    message: "Transaction not found on this chain.",
    hint:
      "Tell the user no transaction with this hash exists on this chain_id and ask them " +
      "to check the hash and network. Do not guess a different hash.",
  },
  BLOCK_NOT_FOUND: {
    code: "REFERENCE_NOT_FOUND",
    message: "The requested block does not exist on this chain.",
    hint: "The block number may be in the future. Use a lower number or \"latest\".",
  },
  // RPC failures use the shared generic codes and their default hints.
  RPC_UNAVAILABLE: {
    code: "UPSTREAM_ERROR",
    message: "The chain RPC provider is unavailable or rejected the request.",
  },
  RPC_RATE_LIMITED: {
    code: "RATE_LIMITED",
    message: "The chain RPC provider is rate limiting requests.",
  },
  RPC_TIMEOUT: {
    code: "TIMEOUT",
    message: "The chain RPC provider did not respond in time.",
    // Shared TIMEOUT hint plus the one chain-specific tip.
    hint:
      "An external service took too long. You may retry once (for event_logs, use a smaller " +
      "block range); if it fails again, tell the user the service is unavailable.",
  },
  INTERNAL_ERROR: {
    code: "INTERNAL_ERROR",
    message: "Internal tool failure.",
  },
} as const satisfies Record<string, { code: ErrorCode; message: string; hint?: string }>;

export type ReadErrorReason = keyof typeof READ_ERRORS;

// Thrown by readers for failures they detect themselves.
export class ReadChainError extends Error {
  override readonly name = "ReadChainError";
  readonly reason: ReadErrorReason;
  readonly hint: string | undefined;
  readonly details: ErrorDetail[] | undefined;

  constructor(
    reason: ReadErrorReason,
    options: { hint?: string; details?: ErrorDetail[]; cause?: unknown; internalMessage?: string } = {},
  ) {
    // internalMessage is for logs only; the public message always comes from READ_ERRORS.
    super(options.internalMessage ?? READ_ERRORS[reason].message, { cause: options.cause });
    this.reason = reason;
    this.hint = options.hint;
    this.details = options.details;
  }

  // The shared MCP error. Its toPayload() is exactly what the client receives.
  toToolError(): ToolError {
    const entry: { code: ErrorCode; message: string; hint?: string } = READ_ERRORS[this.reason];
    return new ToolError(entry.code, entry.message, {
      ...((this.hint ?? entry.hint) === undefined ? {} : { hint: this.hint ?? entry.hint }),
      ...(this.details === undefined ? {} : { details: this.details }),
      cause: this.cause ?? this,
    });
  }
}

export function invalidInputError(error: ZodError): ReadChainError {
  return new ReadChainError("INVALID_INPUT", {
    // Zod issue messages describe the caller's own arguments, so they are safe to show.
    details: error.issues.map((issue) => ({
      ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
      issue: issue.message,
    })),
    cause: error,
  });
}

// Provider wording for "this node has no state for that (old) block".
// Only checked on errors that really came from the RPC layer.
const HISTORICAL_STATE_PATTERNS = [
  /archive/i,
  /missing trie node/i,
  /historical state/i,
  /state (?:is )?(?:not available|unavailable)/i,
  /pruned/i,
];

function isRpcLayerError(e: unknown): boolean {
  return (
    e instanceof HttpRequestError ||
    e instanceof WebSocketRequestError ||
    e instanceof RpcRequestError ||
    e instanceof RpcError
  );
}

// Maps anything a reader can throw to a ReadChainError.
// Order matters: specific outcomes first, generic RPC failure last, unknown -> INTERNAL_ERROR.
export function classifyError(error: unknown): ReadChainError {
  if (error instanceof ReadChainError) return error;
  if (error instanceof ZodError) return invalidInputError(error);

  if (error instanceof BaseError) {
    const has = (pred: (e: unknown) => boolean) => error.walk(pred) !== null;

    if (has((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError))
      return new ReadChainError("CONTRACT_CALL_FAILED", { cause: error });
    if (has((e) => e instanceof BlockNotFoundError))
      return new ReadChainError("BLOCK_NOT_FOUND", { cause: error });
    if (has((e) => e instanceof TransactionNotFoundError || e instanceof TransactionReceiptNotFoundError))
      return new ReadChainError("TX_NOT_FOUND", { cause: error });
    if (has((e) => e instanceof TimeoutError))
      return new ReadChainError("RPC_TIMEOUT", { cause: error });

    // HTTP 429, or JSON-RPC -32005 "limit exceeded".
    if (has((e) =>
      ((e instanceof HttpRequestError || e instanceof RpcRequestError) && e.status === 429) ||
      e instanceof LimitExceededRpcError))
      return new ReadChainError("RPC_RATE_LIMITED", { cause: error });

    if (has(isRpcLayerError)) {
      const text = `${error.message} ${error.details ?? ""}`;
      if (HISTORICAL_STATE_PATTERNS.some((p) => p.test(text)))
        return new ReadChainError("HISTORICAL_STATE_UNAVAILABLE", { cause: error });
      return new ReadChainError("RPC_UNAVAILABLE", { cause: error });
    }
  }

  return new ReadChainError("INTERNAL_ERROR", { cause: error });
}
