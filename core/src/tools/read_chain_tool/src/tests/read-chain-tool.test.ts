// End-to-end test of the read_chain MCP tool through a real MCP server + client
// (in memory). Offline: RPC failures are simulated with an unreachable local URL.
// Run: npx tsx src/tests/read-chain-tool.test.ts
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readChainTool } from "../mcp/read-chain-tool.js";

// Unreachable RPC whose URL contains a fake secret: it must never reach the client.
process.env.RPC_URL_1 = "http://127.0.0.1:9/v2/SECRET_KEY_123";

// Capture what defineTool logs server-side (stderr).
const serverLog: string[] = [];
const origError = console.error;
console.error = (...a: unknown[]) => { serverLog.push(a.map(String).join(" ")); };

// Register exactly the way mcp_tools/server.ts does.
const server = new McpServer({ name: "test", version: "1.0.0" });
server.registerTool(
  readChainTool.name,
  { description: readChainTool.description, inputSchema: readChainTool.inputSchema },
  readChainTool.run,
);
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "test-client", version: "1.0.0" });
await client.connect(clientT);

let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); origError(`ok   ${name}`); }
  catch (e) { failed++; origError(`FAIL ${name}\n     ${(e as Error).message}`); }
}

type Payload = { code: string; message: string; category: string; retryable: boolean; hint: string; details?: { field?: string; issue: string }[] };

// Calls the tool and checks the shared MCP error format.
async function callError(args: Record<string, unknown>): Promise<Payload> {
  const res = await client.callTool({ name: "read_chain", arguments: args });
  const text = (res.content as { type: string; text: string }[])[0]!.text;
  assert.equal(res.isError, true, `expected isError, got: ${text}`);
  const error = (res.structuredContent as { error: Payload }).error;
  assert.deepEqual(JSON.parse(text), { error }, "text content and structuredContent differ");
  assert.deepEqual(Object.keys(error).filter((k) => !["code", "message", "category", "retryable", "hint", "details"].includes(k)), []);
  const all = JSON.stringify(res);
  assert.ok(!all.includes("SECRET_KEY_123") && !all.includes("127.0.0.1"), "provider URL leaked to client");
  return error;
}

await test("tools/list exposes read_chain with operation enum and fields", async () => {
  const { tools } = await client.listTools();
  const tool = tools.find((t) => t.name === "read_chain");
  assert.ok(tool, "read_chain not listed");
  const props = tool.inputSchema.properties as Record<string, { enum?: string[]; description?: string }>;
  assert.deepEqual(props.operation!.enum, ["contract_read", "account_read", "transaction_read", "block_read", "event_logs", "storage_read"]);
  assert.deepEqual(tool.inputSchema.required?.sort(), ["chain_id", "operation"]);
  for (const f of ["address", "contract_address", "transaction_hash", "block_identifier", "from_block", "slot", "mapping_keys"])
    assert.ok(props[f]?.description, `field ${f} missing or undescribed`);
});

await test("field from another operation -> INVALID_INPUT", async () => {
  const e = await callError({ operation: "account_read", chain_id: 1, address: `0x${"1".repeat(40)}`, transaction_hash: `0x${"a".repeat(64)}` });
  assert.equal(e.code, "INVALID_INPUT");
  assert.deepEqual(e.details, [{ field: "transaction_hash", issue: "not used by operation account_read" }]);
});

await test("required field missing for operation -> INVALID_INPUT with field", async () => {
  const e = await callError({ operation: "account_read", chain_id: 1 });
  assert.equal(e.code, "INVALID_INPUT");
  assert.equal(e.details?.[0]?.field, "address");
});

await test("storage action used with contract_read -> INVALID_INPUT", async () => {
  const e = await callError({ operation: "contract_read", chain_id: 1, contract_address: `0x${"1".repeat(40)}`, action: "raw_slot" });
  assert.equal(e.code, "INVALID_INPUT");
  assert.equal(e.details?.[0]?.field, "action");
});

await test("event_logs to_block < from_block -> INVALID_INPUT on to_block", async () => {
  const e = await callError({ operation: "event_logs", chain_id: 1, contract_address: `0x${"1".repeat(40)}`, from_block: 10, to_block: 5 });
  assert.equal(e.code, "INVALID_INPUT");
  assert.equal(e.details?.[0]?.field, "to_block");
});

await test("unsupported chain -> INVALID_INPUT, hint lists supported chains", async () => {
  const e = await callError({ operation: "block_read", chain_id: 999, block_identifier: "latest" });
  assert.equal(e.code, "INVALID_INPUT");
  assert.match(e.hint, /11155111/);
});

await test("RPC unreachable -> REFERENCE_LOOKUP_FAILED, retryable, no URL leak", async () => {
  const e = await callError({ operation: "block_read", chain_id: 1, block_identifier: "latest" });
  assert.equal(e.code, "REFERENCE_LOOKUP_FAILED");
  assert.equal(e.retryable, true);
  assert.equal(e.message, "The chain RPC provider is unavailable or rejected the request.");
  assert.ok(serverLog.some((l) => l.includes("127.0.0.1")), "raw cause should be in the server log");
});

await test("bad operation is rejected by MCP schema validation", async () => {
  const res = await client.callTool({ name: "read_chain", arguments: { operation: "send_eth", chain_id: 1 } });
  assert.equal(res.isError, true);
});

await client.close();
await server.close();
origError(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
