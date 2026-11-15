// server.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { tools } from "./registry.js";

const server = new McpServer({ name: "wallet-tools", version: "1.0.0" });

// Error handling lives in defineTool, so registration is just a loop
for (const tool of tools) {
  server.registerTool(
    tool.name,
    { description: tool.description, inputSchema: tool.inputSchema },
    tool.run
  );
}

await server.connect(new StdioServerTransport());
console.error(`wallet-tools running with ${tools.length} tool(s)`); // stderr only
