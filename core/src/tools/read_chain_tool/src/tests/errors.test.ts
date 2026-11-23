// Offline test for error classification and message safety. No RPC needed.
// Run: npx tsx src/tests/errors.test.ts
import assert from "node:assert/strict";
import {
  BlockNotFoundError, ContractFunctionZeroDataError, HttpRequestError, InvalidParamsRpcError, LimitExceededRpcError,
  RpcRequestError, TimeoutError, TransactionNotFoundError,
} from "viem";
import { failure } from "../readers/common.js";
import { accountRead } from "../readers/account-read.js";
import { eventLogs } from "../readers/event-logs.js";
import { READ_ERRORS, ReadChainError, type ReadErrorReason } from "../errors.js";
import { ERROR_CATALOG } from "../../../../mcp/utils/errors.js";

const SECRET_URL = "https://rpc.example.com/v2/SECRET_KEY_123";
const body = { method: "eth_getStorageAt", params: [] };
let failed = 0;

function check(name: string, result: object, reason: ReadErrorReason) {
  const r = result as { success: boolean; reason?: string; error?: Record<string, unknown>; cause?: unknown };
  const json = JSON.stringify(r);
  const code = READ_ERRORS[reason].code;
  try {
    assert.equal(r.success, false);
    assert.equal(r.reason, reason);
    // What the MCP client sees: shared code, with category/retryable from the shared catalog.
    assert.equal(r.error?.code, code);
    assert.equal(r.error?.category, ERROR_CATALOG[code].category);
    assert.equal(r.error?.retryable, ERROR_CATALOG[code].retryable);
    assert.deepEqual(Object.keys(r.error!).filter((k) => !["code", "message", "category", "retryable", "hint", "details"].includes(k)), [], "extra fields beyond the shared schema");
    assert.ok(!json.includes("SECRET_KEY_123") && !json.includes("rpc.example.com"), "provider URL leaked");
    assert.ok(r.cause !== undefined, "private cause missing");
    console.log(`ok   ${name.padEnd(34)} ${reason.padEnd(29)} -> ${code}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name.padEnd(34)} ${(e as Error).message}\n     ${json}`);
  }
}

// Errors as viem raises them
check("archive node required (403)",
  failure("storage_read", 1, new InvalidParamsRpcError(new RpcRequestError({
    body, url: SECRET_URL, status: 403,
    error: { code: -32602, message: "Archive requests require a personal token." },
  }))), "HISTORICAL_STATE_UNAVAILABLE");
check("missing trie node",
  failure("account_read", 1, new RpcRequestError({
    body, url: SECRET_URL, error: { code: -32000, message: "missing trie node abc (path )" },
  })), "HISTORICAL_STATE_UNAVAILABLE");
check("timeout", failure("block_read", 1, new TimeoutError({ body, url: SECRET_URL })), "RPC_TIMEOUT");
check("HTTP 503", failure("block_read", 1, new HttpRequestError({ url: SECRET_URL, status: 503 })), "RPC_UNAVAILABLE");
check("HTTP 429 rate limit", failure("block_read", 1, new HttpRequestError({ url: SECRET_URL, status: 429 })), "RPC_RATE_LIMITED");
check("JSON-RPC -32005 limit exceeded", failure("block_read", 1, new LimitExceededRpcError(new RpcRequestError({
  body, url: SECRET_URL, error: { code: -32005, message: "limit exceeded" },
}))), "RPC_RATE_LIMITED");
check("block in the future", failure("block_read", 1, new BlockNotFoundError({ blockNumber: 99999999999n })), "BLOCK_NOT_FOUND");
check("tx not found", failure("transaction_read", 1, new TransactionNotFoundError({ hash: `0x${"a".repeat(64)}` })), "TX_NOT_FOUND");
check("contract returned no data", failure("contract_read", 1, new ContractFunctionZeroDataError({ functionName: "symbol" })), "CONTRACT_CALL_FAILED");

// Unknown failures stay internal
check("plain Error (unknown)", failure("block_read", 1, new Error(`boom at ${SECRET_URL}`)), "INTERNAL_ERROR");
check("TypeError (bug)", failure("block_read", 1, new TypeError("x is undefined")), "INTERNAL_ERROR");
check("thrown string", failure("block_read", 1, `oops ${SECRET_URL}`), "INTERNAL_ERROR");

// Real reader paths that fail before any RPC call
check("reader: invalid address", await accountRead({ chain_id: 1, address: "0x123" }), "INVALID_INPUT");
check("reader: null input", await accountRead(null as never), "INVALID_INPUT");
check("reader: unsupported chain", await accountRead({ chain_id: 999, address: `0x${"1".repeat(40)}` }), "UNSUPPORTED_CHAIN");
delete process.env.RPC_URL_137;
// A chain without an RPC URL is unsupported here (the hint lists the configured ones), not an internal error.
check("reader: missing RPC URL (config)", await accountRead({ chain_id: 137, address: `0x${"1".repeat(40)}` }), "UNSUPPORTED_CHAIN");
check("reader: to_block < from_block",
  await eventLogs({ chain_id: 1, contract_address: `0x${"1".repeat(40)}`, from_block: 10, to_block: 5 }), "INVALID_BLOCK_RANGE");

// Public message comes from the catalog, never from internalMessage
const custom = failure("x", 1, new ReadChainError("INTERNAL_ERROR", { internalMessage: `db at ${SECRET_URL}` }));
check("internalMessage stays private", custom, "INTERNAL_ERROR");

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
