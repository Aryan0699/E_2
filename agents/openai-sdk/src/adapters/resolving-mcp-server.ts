// resolving-mcp-server.ts
// Wraps an MCP server so every tool call goes through core's ReferenceGate:
//   - arguments: placeholders (<Public_address1>, <Resolved1>) → real values, scoped to the
//     calling user + chat (taken from the SDK run context = the trusted host, never the model);
//   - output: real values → placeholders again, so the model never reads raw addresses/emails.
// The host identity travels only inside this process: it is stripped before the MCP child.

import type { MCPServer, MCPToolMetaContext } from "@openai/agents";
import type { ChatScope, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";
import type { TurnHost } from "../orchestrator.js";

type McpTool = Awaited<ReturnType<MCPServer["listTools"]>>[number];
type ToolContent = Awaited<ReturnType<MCPServer["callTool"]>>;

/** Private _meta key carrying the host from toolMetaResolver to callTool. Never forwarded. */
const HOST_KEY = "__wallet_agent_host";

/** Argument the host (never the model) fills for contract tools; see core/src/mcp/mcp_tools/build_contract.ts. */
const HOST_ARG = "_host";
const HOST_SCOPED_TOOLS: ReadonlySet<string> = new Set(["build_standard_contract", "build_custom_contract"]);

const PLACEHOLDER_NOTE = 'A placeholder such as "<Public_address1>" may be passed instead of a literal value.';

/** Lets string fields accept placeholders: drop `pattern`/`format` and say so in the description. */
function relaxSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(relaxSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) out[key] = relaxSchema(value);
  if (out["type"] === "string" && ("pattern" in out || "format" in out)) {
    delete out["pattern"];
    delete out["format"];
    out["description"] = [out["description"], PLACEHOLDER_NOTE].filter(Boolean).join(" ");
  }
  return out;
}

/** The model never sees the host-only argument. */
function hideHostArg(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  const s = schema as { properties?: Record<string, unknown>; required?: string[] };
  if (!s.properties || !(HOST_ARG in s.properties)) return schema;
  const { [HOST_ARG]: _hidden, ...properties } = s.properties;
  return { ...s, properties, ...(s.required ? { required: s.required.filter((k) => k !== HOST_ARG) } : {}) };
}

function scopeFrom(meta: Record<string, unknown> | null | undefined): ChatScope | null {
  const host = meta?.[HOST_KEY] as Partial<TurnHost> | undefined;
  return host?.userId && host.chatSessionId ? { userId: host.userId, chatSessionId: host.chatSessionId } : null;
}

export function withReferenceGate(inner: MCPServer, gate: ReferenceGate): MCPServer {
  const wrapper: MCPServer = {
    get name() {
      return inner.name;
    },
    cacheToolsList: inner.cacheToolsList,
    // The allowlist lives on the wrapped server; the SDK reads it from whatever it is given.
    ...(inner.toolFilter ? { toolFilter: inner.toolFilter } : {}),

    toolMetaResolver: (ctx: MCPToolMetaContext) => {
      const host = ctx.runContext.context as Partial<TurnHost> | undefined;
      return host?.userId && host.chatSessionId
        ? { [HOST_KEY]: { userId: host.userId, chatSessionId: host.chatSessionId } }
        : null;
    },

    connect: () => inner.connect(),
    close: () => inner.close(),
    invalidateToolsCache: () => inner.invalidateToolsCache(),

    async listTools(): Promise<McpTool[]> {
      return (await inner.listTools()).map((t) => ({ ...t, inputSchema: hideHostArg(relaxSchema(t.inputSchema)) as McpTool["inputSchema"] }));
    },

    async callTool(toolName, args, meta, options): Promise<ToolContent> {
      const scope = scopeFrom(meta);
      // Not called from a chat turn (e.g. the CLI): no references to resolve.
      if (!scope) return inner.callTool(toolName, args, meta, options);

      // Never accept a host field from the model.
      const modelArgs = args ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== HOST_ARG)) : args;
      const resolved = await gate.resolveArgs(modelArgs, scope, toolName);
      if (!resolved.ok) {
        // Same shape as core's tool errors, so the model reads it like any other tool failure.
        return [{ type: "text", text: JSON.stringify({ error: { code: resolved.code, message: resolved.message } }) }] as ToolContent;
      }
      // Contract tools check the request against the user's own words: they get the chat scope and the args as the
      // model wrote them (placeholders intact), both from this trusted host.
      const callArgs = HOST_SCOPED_TOOLS.has(toolName) && resolved.args
        ? { ...resolved.args, [HOST_ARG]: { userId: scope.userId, chatSessionId: scope.chatSessionId, unresolvedArgs: modelArgs } }
        : resolved.args;
      const content = await inner.callTool(toolName, callArgs, null, options);
      return Promise.all(
        content.map(async (item) =>
          item.type === "text" && typeof item.text === "string" ? { ...item, text: await gate.maskOutput(item.text, scope) } : item,
        ),
      ) as Promise<ToolContent>;
    },
  };
  return wrapper;
}
