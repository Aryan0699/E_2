// Success path through the read_chain MCP tool. Needs a working SEPOLIA_RPC_URL.
// Run: npx tsx src/tests/read-chain-tool.smoke.ts
import { readChainTool } from "../mcp/read-chain-tool.js";

const calls = [
  { operation: "block_read", chain_id: 11155111, block_identifier: "finalized" },
  { operation: "account_read", chain_id: 11155111, address: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14", include: ["balance", "nonce"] },
  { operation: "storage_read", chain_id: 11155111, contract_address: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14", action: "raw_slot", slot: "0", block_reference: "finalized" },
];

let failed = 0;
for (const args of calls) {
  const res = await readChainTool.run(args);
  const text = (res.content as { text: string }[])[0]!.text;
  console.log(`--- ${args.operation}: ${res.isError ? "ERROR" : "ok"}\n${text.slice(0, 600)}${text.length > 600 ? "\n..." : ""}`);
  if (res.isError) failed++;
}
if (failed) throw new Error(`${failed} read_chain smoke call(s) failed`);
