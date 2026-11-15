// tool-provider.ts
// How the agent layer gets tools. Only adapters know which transport (stdio, HTTP)
// is behind it. The allowlist is applied inside the adapter, so callers only ever
// see the tools they are permitted to use.

import type { MCPServer } from "@openai/agents";

export interface ToolInfo {
  name: string;
  description: string;
}

export interface ToolProvider {
  connect(): Promise<void>;
  /** Tools that pass the allowlist (for the Planner's capability summary). */
  listTools(): Promise<ToolInfo[]>;
  /** SDK MCP server handles to hand to an Agent's `mcpServers`. Already filtered. */
  servers(): MCPServer[];
  close(): Promise<void>;
}
