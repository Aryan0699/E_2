// resolving-mcp-server.ts
// Wraps an MCP server so every tool call goes through core's ReferenceGate:
//   - arguments: saved placeholders (<Placeholder_Public_address1>) → real values, scoped to the
//     calling user + chat (taken from the SDK run context = the trusted host, never the model);
//   - output: real values → placeholders again, so the model never reads raw addresses/emails.
// The host identity travels inside this process under a private _meta key. withHostMeta turns it into the one
// _meta key the tool server reads (HOST_META_KEY): who is calling, never anything the model wrote.

import type { MCPServer, MCPToolMetaContext } from "@openai/agents";
import type { ChatHost, ChatScope, ReferenceGate } from "../../../../core/src/chat/agent-runtime.js";

type McpTool = Awaited<ReturnType<MCPServer["listTools"]>>[number];
type ToolContent = Awaited<ReturnType<MCPServer["callTool"]>>;

/** Private _meta key carrying the host from toolMetaResolver to callTool. Never forwarded as is. */
const HOST_KEY = "__wallet_agent_host";

/** The _meta key core's tool server reads (core/src/mcp/host_context.ts). Keep the two in sync. */
export const HOST_META_KEY = "wallet-agent/host";

/** Argument the host (never the model) fills for contract tools; see core/src/mcp/mcp_tools/build_contract.ts. */
const HOST_ARG = "_host";
const HOST_SCOPED_TOOLS: ReadonlySet<string> = new Set(["build_standard_contract", "build_custom_contract"]);

/**
 * Tools that resolve placeholders themselves (resolve and reference_calculator accept references,
 * not their raw values). The gate must NOT rewrite their
 * arguments here; they still get the caller through withHostMeta, and their output is still masked.
 */
export const SELF_RESOLVING_TOOLS: ReadonlySet<string> = new Set(["reference_calculator", "resolve"]);

/** What travels with a call: who is calling, and which turn (the trace id). */
interface CallHost {
  readonly userId: string;
  readonly chatSessionId: string;
  readonly walletAddress?: string;
  readonly walletChainId?: number;
  readonly turnId?: string;
}

/** The private meta for one call, from the SDK run context (= the trusted ChatHost). Null outside a chat turn. */
function hostMeta(ctx: MCPToolMetaContext): Record<string, unknown> | null {
  const host = ctx.runContext.context as Partial<ChatHost> | undefined;
  if (!host?.userId || !host.chatSessionId) return null;
  const call: CallHost = {
    userId: host.userId,
    chatSessionId: host.chatSessionId,
    ...(host.walletAddress ? { walletAddress: host.walletAddress } : {}),
    ...(host.walletChainId !== undefined ? { walletChainId: host.walletChainId } : {}),
    ...(host.turnId ? { turnId: host.turnId } : {}),
  };
  return { [HOST_KEY]: call };
}

/** The _meta sent to the tool server: only HOST_META_KEY, rebuilt from the private key (never passed through). */
function wireMeta(meta: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  const host = meta?.[HOST_KEY] as CallHost | undefined;
  return host?.userId && host.chatSessionId ? { [HOST_META_KEY]: host } : null;
}

/** Sends the turn's signed-in user with every tool call, so the tool server acts for that user (and no other). */
export function withHostMeta(inner: MCPServer): MCPServer {
  return {
    get name() {
      return inner.name;
    },
    cacheToolsList: inner.cacheToolsList,
    ...(inner.toolFilter ? { toolFilter: inner.toolFilter } : {}),
    toolMetaResolver: hostMeta,
    connect: () => inner.connect(),
    close: () => inner.close(),
    invalidateToolsCache: () => inner.invalidateToolsCache(),
    listTools: () => inner.listTools(),
    callTool: (toolName, args, meta, options) => inner.callTool(toolName, args, wireMeta(meta), options),
  };
}

const PLACEHOLDER_NOTE = 'A placeholder such as "<Placeholder_Public_address1>" may be passed instead of a literal value.';

/** Lets string fields accept placeholders: drop `pattern`/`format` and say so in the description. */
function relaxSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  const s = { ...(schema as Record<string, unknown>) };
  if (s["type"] === "string") {
    delete s["pattern"];
    delete s["format"];
    const d = typeof s["description"] === "string" ? s["description"] : "";
    s["description"] = d ? `${d} (${PLACEHOLDER_NOTE})` : PLACEHOLDER_NOTE;
  }
  // Coerce numbers/integers to string so the LLM can pass a placeholder (e.g. <Placeholder_Amount1>) into numeric fields.
  if (s["type"] === "number" || s["type"] === "integer") {
    s["type"] = ["string", s["type"] as string];
    const d = typeof s["description"] === "string" ? s["description"] : "";
    s["description"] = d ? `${d} (${PLACEHOLDER_NOTE})` : PLACEHOLDER_NOTE;
  }
  if (s["properties"] && typeof s["properties"] === "object") {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s["properties"] as Record<string, unknown>)) props[k] = relaxSchema(v);
    s["properties"] = props;
  }
  if (s["items"]) s["items"] = relaxSchema(s["items"]);
  return s;
}

/** The model never sees the host-only argument. */
function hideHostArg(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  const s = schema as { properties?: Record<string, unknown>; required?: string[] };
  if (!s.properties || !(HOST_ARG in s.properties)) return schema;
  const { [HOST_ARG]: _hidden, ...properties } = s.properties;
  return { ...s, properties, ...(s.required ? { required: s.required.filter((k) => k !== HOST_ARG) } : {}) };
}

/** If a numeric field in the schema was resolved to a string, parse it back to a number. */
function coerceNumbers(value: unknown, schema: unknown): unknown {
  if (value === null || value === undefined || !schema || typeof schema !== "object") return value;
  const s = schema as Record<string, unknown>;
  const t = s["type"];
  const isNumeric = t === "number" || t === "integer" || (Array.isArray(t) && (t.includes("number") || t.includes("integer")));
  if (isNumeric && typeof value === "string") {
    const n = Number(value);
    if (!Number.isNaN(n)) return n;
  }
  if (Array.isArray(value) && s["items"]) return value.map((item) => coerceNumbers(item, s["items"]));
  if (value && typeof value === "object" && s["properties"] && typeof s["properties"] === "object") {
    const props = s["properties"] as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) out[key] = key in props ? coerceNumbers(v, props[key]) : v;
    return out;
  }
  return value;
}

function scopeFrom(meta: Record<string, unknown> | null | undefined): ChatScope | null {
  const host = meta?.[HOST_KEY] as Partial<ChatHost> | undefined;
  return host?.userId && host.chatSessionId ? { userId: host.userId, chatSessionId: host.chatSessionId } : null;
}

export function withReferenceGate(inner: MCPServer, gate: ReferenceGate): MCPServer {
  // Each tool's own (unrelaxed) input schema, to turn resolved numeric placeholders back into numbers.
  const schemas = new Map<string, unknown>();
  const schemaOf = async (toolName: string): Promise<unknown> => {
    if (!schemas.has(toolName)) for (const t of await inner.listTools()) schemas.set(t.name, t.inputSchema);
    return schemas.get(toolName);
  };
  const wrapper: MCPServer = {
    get name() {
      return inner.name;
    },
    // The allowlist lives on the wrapped server; the SDK reads it from whatever it is given.
    ...(inner.toolFilter ? { toolFilter: inner.toolFilter } : {}),

    toolMetaResolver: hostMeta,
    // listTools below rewrites schemas on every call, so the SDK must not cache this wrapper's list.
    cacheToolsList: false,

    connect: () => inner.connect(),
    close: () => inner.close(),
    invalidateToolsCache: () => inner.invalidateToolsCache(),

    async listTools(): Promise<McpTool[]> {
      const tools = await inner.listTools();
      for (const t of tools) schemas.set(t.name, t.inputSchema);
      return tools.map((t) => ({ ...t, inputSchema: hideHostArg(relaxSchema(t.inputSchema)) as McpTool["inputSchema"] }));
    },

    async callTool(toolName, args, meta, options): Promise<ToolContent> {
      const scope = scopeFrom(meta);
      // Not called from a chat turn (e.g. the CLI): no references to resolve.
      if (!scope) return inner.callTool(toolName, args, meta, options);

      // Never accept a host field from the model.
      const modelArgs = args ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== HOST_ARG)) : args;

      let content: ToolContent;
      if (SELF_RESOLVING_TOOLS.has(toolName)) {
        // Placeholders stay as-is: the tool resolves them through the same gate itself, for the caller that
        // withHostMeta sends in _meta.
        content = await inner.callTool(toolName, modelArgs, meta, options);
      } else {
        const resolved = await gate.resolveArgs(modelArgs, scope, toolName);
        if (!resolved.ok) {
          // Same shape as core's tool errors, so the model reads it like any other tool failure.
          return [{ type: "text", text: JSON.stringify({ error: { code: resolved.code, message: resolved.message } }) }] as ToolContent;
        }
        // The private host meta goes on to the inner server (withHostMeta), which sends only the caller's identity.
        const coerced = coerceNumbers(resolved.args, await schemaOf(toolName)) as typeof resolved.args;
        // Contract tools check the request against the user's own words: they get the chat scope and the args as the
        // model wrote them (placeholders intact), both from this trusted host.
        const callArgs = HOST_SCOPED_TOOLS.has(toolName) && coerced
          ? { ...coerced, [HOST_ARG]: { userId: scope.userId, chatSessionId: scope.chatSessionId, unresolvedArgs: modelArgs } }
          : coerced;
        content = await inner.callTool(toolName, callArgs, meta, options);
      }
      return Promise.all(
        content.map(async (item) =>
          item.type === "text" && typeof item.text === "string" ? { ...item, text: await gate.maskOutput(item.text, scope) } : item,
        ),
      );
    },
  };
  return wrapper;
}