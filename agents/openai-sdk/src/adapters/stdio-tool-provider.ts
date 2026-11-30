// stdio-tool-provider.ts
// ToolProvider over an MCP server spawned as a child process (stdio transport).
// The allowlist is enforced here with the SDK's static tool filter, so the model
// never sees a tool outside it — not just "told not to use" it.

import path from "node:path";
import { MCPServerStdio, createMCPToolStaticFilter, type MCPServer } from "@openai/agents";
import type { ToolInfo, ToolProvider } from "../ports/tool-provider.js";

export interface StdioToolProviderOptions {
  command: string;
  args: string[];
  cwd: string;
  allowedTools: string[];
  /**
   * Extra environment for the server process (e.g. the trusted MCP_HOST_* identity). The SDK merges it over its
   * minimal default environment; the server also loads its own .env.
   */
  env?: Record<string, string>;
  name?: string;
}

export class StdioToolProvider implements ToolProvider {
  private readonly server: MCPServerStdio;
  private readonly allowed: Set<string>;

  constructor(opts: StdioToolProviderOptions) {
    if (opts.allowedTools.length === 0) throw new Error("StdioToolProvider needs a non-empty allowlist");
    this.allowed = new Set(opts.allowedTools);
    const toolFilter = createMCPToolStaticFilter({ allowed: opts.allowedTools });
    // The MCP child needs the same Linux session bus to open the encrypted app database.
    const keyringEnv: Record<string, string> = {};
    for (const name of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] as const) {
      const value = process.env[name];
      if (value) keyringEnv[name] = value;
    }
    this.server = new MCPServerStdio({
      name: opts.name ?? "wallet-tools",
      command: opts.command,
      args: opts.args,
      cwd: path.resolve(opts.cwd),
      cacheToolsList: true,
      // The child compiles TypeScript via tsx on start (the SDK's 5 s default is too tight on cold starts), and
      // contract builds call an LLM and a compiler inside one tool call.
      clientSessionTimeoutSeconds: Number(process.env.MCP_CLIENT_TIMEOUT_SECONDS) || 1800,
      // callTool ignores the session timeout above and defaults to 60 s, which cancelled long contract builds.
      // Effectively unbounded (24 h; setTimeout caps at ~24.8 d). The user's Stop button still aborts via the abort signal.
      timeout: Number(process.env.MCP_TOOL_TIMEOUT_MS) || 24 * 60 * 60 * 1000,
      env: { ...keyringEnv, ...opts.env },
      ...(toolFilter ? { toolFilter } : {}),
    });
  }

  async connect(): Promise<void> {
    //console.log("hehehehehehhehehehehxxxxxxxxhehehehehe")
    await this.server.connect();
    //console.log("finishhehehehehehehxxxxxxxxfinshhhhhhhhhh")
    const tools = await this.listTools();
    const missing = [...this.allowed].filter((n) => !tools.some((t) => t.name === n));
    if (missing.length) console.error(`[tools] warning: allowlisted but not offered by server: ${missing.join(", ")}`);
    console.error(`[tools] connected; allowed: ${tools.map((t) => t.name).join(", ") || "(none)"}`);
  }

  // MCPServer.listTools() returns everything; the SDK applies toolFilter only when it
  // builds an agent's tool list. Apply the same allowlist here for discovery.
  async listTools(): Promise<ToolInfo[]> {
    const all = await this.server.listTools();
    return all
      .filter((t) => this.allowed.has(t.name))
      .map((t) => ({ name: t.name, description: t.description ?? "" }));
  }

  servers(): MCPServer[] {
    return [this.server];
  }

  async close(): Promise<void> {
    await this.server.close();
  }
}
