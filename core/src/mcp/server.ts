// server.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { tools } from "./registry.js";
import { configureHostRuntimes, TRANSACTION_TOOLS } from "./host_runtime.js";
import { installFocusedConsole } from '../logger/debug-console.js';

installFocusedConsole();

const server = new McpServer({ name: "wallet-tools", version: "1.0.0" });

// Error handling lives in defineTool, so registration is just a loop
for (const tool of tools) {
  server.registerTool(
    tool.name,
    { description: tool.description, inputSchema: tool.inputSchema },
    tool.run
  );
}

// Orchestrator, simulation and execution tools: the caller comes with each call (stderr only: stdout is the protocol).
const host = configureHostRuntimes({ warmUpFirewall: true });
if (host.enabled) {
  const who = host.fallbackIdentity ? "per-call user, else MCP_HOST_*" : "per-call signed-in user only";
  console.error(`wallet-tools: transaction tools enabled (${TRANSACTION_TOOLS.join(", ")}; identity: ${who})`);
} else {
  console.error(`wallet-tools: transaction tools disabled: ${host.reason}`);
}

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  try {
    await host.close(); // simulator forks and the app database
  } catch (e) {
    console.error(JSON.stringify({ level: "error", event: "host_runtime_close_failed", cause: String(e) }));
  }
  process.exit(0);
};
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
// The client closing stdin is how a stdio MCP server is normally told to stop.
process.stdin.once("end", () => void stop());

await server.connect(new StdioServerTransport());
console.error(`wallet-tools running with ${tools.length} tool(s)`); // stderr only
