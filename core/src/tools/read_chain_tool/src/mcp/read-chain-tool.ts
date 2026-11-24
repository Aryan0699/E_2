// read-chain-tool.ts
//
// One MCP tool, `read_chain`, in front of the six read-only EVM readers.
// Built with the shared defineTool / ToolError (core/src/mcp), so success and
// error results look the same as every other tool on the server.
//
// Flow:
//   LLM call { operation, chain_id, ...fields }
//     -> reject fields that this operation does not use (INVALID_INPUT)
//     -> route to the reader by `operation`
//     -> success: return { operation, chain_id, data, provenance? }
//        failure: throw the shared ToolError (safe payload; raw cause only logged)
//
// The six reader files are not modified: each still validates its own input,
// applies its own defaults and enforces its own cross-field rules.

import { z } from "zod";
import { defineTool, type ToolContext, type ToolDef } from "../../../../mcp/define_tool.js";
import { ToolError, abortable } from "../../../../mcp/utils/errors.js";
import { ReadChainError } from "../errors.js";
import type { ReadFailure } from "../readers/common.js";
import { AddressSchema, BlockRefSchema, HashSchema } from "../readers/common.js";
import { contractRead, ContractReadSchema } from "../readers/contract-read.js";
import { accountRead, AccountReadSchema } from "../readers/account-read.js";
import { transactionRead, TransactionReadSchema } from "../readers/transaction-read.js";
import { blockRead, BlockReadSchema } from "../readers/block-read.js";
import { eventLogs, EventLogsSchema } from "../readers/event-logs.js";
import { storageRead, StorageReadSchema } from "../readers/storage-read.js";

// operation -> reader + the fields that reader accepts (taken from its own schema,
// so this list cannot drift from the reader).
const OPERATIONS = {
  contract_read:    { run: contractRead,    fields: Object.keys(ContractReadSchema.shape) },
  account_read:     { run: accountRead,     fields: Object.keys(AccountReadSchema.shape) },
  transaction_read: { run: transactionRead, fields: Object.keys(TransactionReadSchema.shape) },
  block_read:       { run: blockRead,       fields: Object.keys(BlockReadSchema.shape) },
  event_logs:       { run: eventLogs,       fields: Object.keys(EventLogsSchema.shape) },
  storage_read:     { run: storageRead,     fields: Object.keys(StorageReadSchema.shape) },
} as const;

type Operation = keyof typeof OPERATIONS;
const OPERATION_NAMES = Object.keys(OPERATIONS) as [Operation, ...Operation[]];

// One flat input shape (defineTool needs a ZodRawShape).
// Everything except operation and chain_id is optional here because each field
// belongs to only some operations; the reader enforces what it requires.
// No defaults here: defaults differ per reader and are applied by the reader.
export const ReadChainInputShape = {
  operation: z.enum(OPERATION_NAMES).describe(
    "Which read to perform. See the tool description for the fields each operation uses."),
  chain_id: z.number().int().positive().describe(
    "EVM chain id, e.g. 1 (Ethereum), 11155111 (Sepolia), 31337 (local). Any chain this server has an RPC " +
    "URL for; an unconfigured chain answers with the list of configured ones."),

  // shared by several operations
  contract_address: AddressSchema.optional().describe(
    "contract_read, event_logs, storage_read: the contract address (0x + 40 hex)."),
  block_reference: BlockRefSchema.optional().describe(
    "contract_read, account_read, storage_read: block to read state at. A block number or " +
    "\"latest\" | \"finalized\" | \"safe\" | \"pending\" | \"earliest\". Default latest. " +
    "Old block numbers need an archive RPC; prefer \"finalized\" or a recent block."),
  action: z.union([ContractReadSchema.shape.action, StorageReadSchema.shape.action]).optional().describe(
    "contract_read: \"read_function\" | \"get_bytecode\". " +
    "storage_read: \"raw_slot\" | \"mapping_slot\" | \"nested_mapping_slot\" | \"account_proof\"."),
  include: z.union([
    AccountReadSchema.shape.include.unwrap().unwrap(),
    TransactionReadSchema.shape.include.unwrap().unwrap(),
  ]).optional().describe(
    "account_read: any of \"balance\", \"nonce\", \"code\", \"code_classification\" (default all). " +
    "transaction_read: any of \"transaction\", \"receipt\", \"confirmations\" (default all)."),

  // contract_read
  abi: ContractReadSchema.shape.abi.describe(
    "contract_read with read_function: ABI fragment(s) containing the function. Must be view or pure."),
  function_name: ContractReadSchema.shape.function_name.describe(
    "contract_read with read_function: function name, e.g. \"balanceOf\"."),
  args: ContractReadSchema.shape.args.unwrap().describe(
    "contract_read with read_function: function arguments in ABI order. Default []."),

  // account_read
  address: AddressSchema.optional().describe("account_read: the account address (0x + 40 hex)."),

  // transaction_read
  transaction_hash: HashSchema.optional().describe("transaction_read: transaction hash (0x + 64 hex)."),

  // block_read
  block_identifier: BlockRefSchema.optional().describe(
    "block_read (required): a block number or \"latest\" | \"finalized\" | \"safe\" | \"pending\" | \"earliest\"."),
  include_transactions: BlockReadSchema.shape.include_transactions.unwrap().describe(
    "block_read: true returns full transaction objects instead of hashes. Default false."),

  // event_logs
  from_block: EventLogsSchema.shape.from_block.optional().describe("event_logs (required): first block number."),
  to_block: EventLogsSchema.shape.to_block.optional().describe(
    "event_logs (required): last block number or \"latest\". Must be >= from_block."),
  topics: EventLogsSchema.shape.topics.describe(
    "event_logs: topic filter. topics[0] is the event signature hash; null matches anything."),
  max_logs: EventLogsSchema.shape.max_logs.unwrap().describe(
    "event_logs: maximum logs returned, 1-2000. Default 500. Result says if it was truncated."),

  // storage_read
  slot: StorageReadSchema.shape.slot.describe("storage_read with raw_slot: slot number, decimal or 0x hex."),
  mapping_base_slot: StorageReadSchema.shape.mapping_base_slot.describe(
    "storage_read with mapping_slot / nested_mapping_slot: the mapping's declared slot."),
  mapping_keys: StorageReadSchema.shape.mapping_keys.describe(
    "storage_read with mapping_slot / nested_mapping_slot: keys from outermost to innermost, " +
    "each { key, key_type: \"address\" | \"uint256\" | \"bytes32\" | \"bool\" }."),
};

// Same shape as the other MCP adapters (e.g. ResolveMcpSchema): registry.ts uses ReadChainSchema.shape.
export const ReadChainSchema = z.object(ReadChainInputShape);
export type ReadChainInput = z.infer<typeof ReadChainSchema>;

export const READ_CHAIN_DESCRIPTION =
  "Reads data from an EVM blockchain. Read-only: never signs or sends transactions. " +
  "Set 'operation' and only the fields that operation uses (other fields are rejected):\n" +
  "- contract_read: call a view/pure function (contract_address, action=\"read_function\", abi, " +
  "function_name, args) or get bytecode (contract_address, action=\"get_bytecode\"). Optional block_reference.\n" +
  "- account_read: balance, nonce and code of an address (address; optional include, block_reference).\n" +
  "- transaction_read: transaction, receipt, status and confirmations (transaction_hash; optional include).\n" +
  "- block_read: block header and transaction hashes (block_identifier; optional include_transactions).\n" +
  "- event_logs: raw event logs of a contract (contract_address, from_block, to_block; optional topics, max_logs).\n" +
  "- storage_read: a raw storage slot (action=\"raw_slot\", slot), a Solidity mapping value " +
  "(action=\"mapping_slot\" or \"nested_mapping_slot\", mapping_base_slot, mapping_keys) or an account proof " +
  "(action=\"account_proof\"); needs contract_address, optional block_reference. Use only with a known storage layout.\n" +
  "Every call needs chain_id. Values such as balances are returned as raw integer strings (wei / base units). " +
  "Returns JSON { operation, chain_id, data, provenance? }; provenance gives the block the state was read at.";

// Shared ToolError from a reader failure. The payload is already in the shared
// schema; the ReadChainError (carrying reason) goes in as `cause` (logged by defineTool, never sent).
function toToolError(failure: ReadFailure): ToolError {
  const { code, message, hint, details } = failure.error;
  return new ToolError(code, message, {
    hint,
    ...(details === undefined ? {} : { details }),
    cause: failure.cause,
  });
}

// The MCP handler (registry.ts: `handler: readChain`). Returns the result object;
// on failure throws the shared ToolError, which defineTool turns into isError.
export async function readChain(args: ReadChainInput, ctx: ToolContext = {}) {
  const { operation, ...rest } = args as Record<string, unknown>;
  const op = OPERATIONS[operation as Operation];
  if (!op) {
    // MCP validates the enum before calling us; this guards direct calls.
    throw new ReadChainError("INVALID_INPUT", {
      details: [{ field: "operation", issue: `must be one of: ${OPERATION_NAMES.join(", ")}` }],
    }).toToolError();
  }

  // Fields from another operation are a caller mistake: reject instead of silently ignoring.
  const allowed = new Set<string>(op.fields);
  const unused = Object.keys(rest).filter((k) => rest[k] !== undefined && !allowed.has(k));
  if (unused.length > 0) {
    throw new ReadChainError("INVALID_INPUT", {
      details: unused.map((field) => ({ field, issue: `not used by operation ${String(operation)}` })),
    }).toToolError();
  }

  // viem reads take no per-call AbortSignal, so on cancel we stop waiting and
  // return CANCELLED at once. The RPC call finishes in the background (it has
  // its own 15s timeout) and its result is dropped; it is read-only, so this is safe.
  const result = await abortable(op.run(rest as never), ctx.signal);
  if (!result.success) throw toToolError(result as ReadFailure);

  const { chain_id, data } = result;
  return {
    operation,
    chain_id,
    data,
    ...("provenance" in result && result.provenance ? { provenance: result.provenance } : {}),
  };
}

// Ready-made ToolDef, identical to the registry.ts entry. Used by this package's tests.
export const readChainTool: ToolDef = defineTool({
  name: "read_chain",
  description: READ_CHAIN_DESCRIPTION,
  inputSchema: ReadChainSchema.shape,
  handler: readChain,
});
