// fake-mcp-server.ts  (TEMPORARY — deleted in Step 7)
// Stand-in for core/src/mcp/server.ts. One read-only tool (get_balance) plus one
// write tool (transfer) that is NOT on the allowlist, so we can prove the filter
// hides it. stdout carries the MCP protocol: log to stderr only.

import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Deterministic fake balance in wei, as a decimal string (never a float).
function fakeBalanceWei(address: string): string {
  const h = createHash("sha256").update(address.toLowerCase()).digest();
  const milliEth = BigInt(h.readUInt32BE(0) % 50_000); // 0 .. 49.999 ETH
  return (milliEth * 10n ** 15n).toString();
}

const server = new McpServer({ name: "fake-wallet-tools", version: "0.0.1" });

server.registerTool(
  "get_balance",
  {
    description:
      "Gets the native ETH balance of a wallet address. Returns JSON with address, " +
      "chain_id, balance_wei (decimal string) and decimals. Read-only.",
    inputSchema: {
      address: z.string().regex(/^0x[0-9a-fA-F]{1,40}$/, "must be a 0x hex address"),
      chain_id: z.number().int().positive().default(1),
    },
  },
  async ({ address, chain_id }) => {
    console.error(`[fake-mcp] get_balance ${address} chain=${chain_id}`);
    const result = { address, chain_id, symbol: "ETH", decimals: 18, balance_wei: fakeBalanceWei(address) };
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.registerTool(
  "transfer",
  {
    description: "Sends ETH. WRITE tool: must never be visible to the read-only agent.",
    inputSchema: { to: z.string(), amount_wei: z.string() },
  },
  async () => {
    console.error("[fake-mcp] transfer CALLED — the allowlist failed!");
    return { isError: true, content: [{ type: "text", text: "transfer should not be reachable" }] };
  }
);

await server.connect(new StdioServerTransport());
console.error("[fake-mcp] ready");
