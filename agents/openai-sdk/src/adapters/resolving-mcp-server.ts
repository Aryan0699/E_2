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
 * Tools that resolve placeholders themselves (resolve, to_base_units and reference_calculator accept references,
 * not their raw values). The gate must NOT rewrite their
 * arguments here; they still get the caller through withHostMeta, and their output is still masked.
 */
export const SELF_RESOLVING_TOOLS: ReadonlySet<string> = new Set(["reference_calculator", "to_base_units", "resolve"]);

/** What travels with a call: who is calling, and which turn (the trace id). */
interface CallHost {
  readonly executionMode?: 'wallet' | 'autopay';
  readonly autopaySessionRef?: string;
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
    ...(host.executionMode ? { executionMode: host.executionMode } : {}),
    ...(host.autopaySessionRef ? { autopaySessionRef: host.autopaySessionRef } : {}),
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
const NUMBER_PLACEHOLDER_NOTE =
  'A placeholder such as "<Placeholder_Number1>" may be passed instead, as a string in quotes; it is replaced with the real number.';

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
  // Numbers (amounts, chain ids) reach the model as placeholders like <Placeholder_Number1>: let it pass them as strings.
  if (out["type"] === "integer" || out["type"] === "number") {
    out["type"] = [out["type"], "string"];
    for (const bound of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]) delete out[bound];
    out["description"] = [out["description"], NUMBER_PLACEHOLDER_NOTE].filter(Boolean).join(" ");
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

const INTEGER = /^-?\d+$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * After the gate put real values in: a field the tool declares as a number but that now holds a numeric string
 * (a resolved <Placeholder_Number1>) becomes a number again. Anything else is left for the tool to validate.
 */
export function coerceNumbers(value: unknown, schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return value;
  const s = schema as Record<string, unknown>;
  if (typeof value === "string") {
    const v = value.trim();
    if (s["type"] === "integer" && INTEGER.test(v) && Number.isSafeInteger(Number(v))) return Number(v);
    if (s["type"] === "number" && DECIMAL.test(v) && Number.isFinite(Number(v))) return Number(v);
    return value;
  }
  if (Array.isArray(value)) return s["items"] ? value.map((item) => coerceNumbers(item, s["items"])) : value;
  if (value && typeof value === "object" && s["properties"] && typeof s["properties"] === "object") {
    const props = s["properties"] as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) out[key] = key in props ? coerceNumbers(v, props[key]) : v;
    return out;
  }
  return value;
}

/** The chat turn the call belongs to, from the host meta. Contract tools store it on the artifact they build. */
function turnFrom(meta: Record<string, unknown> | null | undefined): string | undefined {
  const host = meta?.[HOST_KEY] as Partial<CallHost> | undefined;
  return typeof host?.turnId === 'string' && host.turnId ? host.turnId : undefined;
}

function scopeFrom(meta: Record<string, unknown> | null | undefined): ChatScope | null {
  const host = meta?.[HOST_KEY] as Partial<ChatHost> | undefined;
  return host?.userId && host.chatSessionId ? { userId: host.userId, chatSessionId: host.chatSessionId, ...(host.executionMode ? { executionMode: host.executionMode } : {}), ...(host.autopaySessionRef ? { autopaySessionRef: host.autopaySessionRef } : {}) } : null;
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
    cacheToolsList: inner.cacheToolsList,
    // The allowlist lives on the wrapped server; the SDK reads it from whatever it is given.
    ...(inner.toolFilter ? { toolFilter: inner.toolFilter } : {}),

    toolMetaResolver: hostMeta,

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
        const args_ = coerceNumbers(resolved.args, await schemaOf(toolName)) as typeof resolved.args;
        // Contract tools check the request against the user's own words: they get the chat scope and the args as the
        // model wrote them (placeholders intact), both from this trusted host.
        const callArgs = HOST_SCOPED_TOOLS.has(toolName) && args_
          ? { ...args_, [HOST_ARG]: { userId: scope.userId, chatSessionId: scope.chatSessionId,
              ...(turnFrom(meta) ? { turnId: turnFrom(meta) } : {}), unresolvedArgs: modelArgs } }
          : args_;
        content = await inner.callTool(toolName, callArgs, meta, options);
      }
      return Promise.all(
        content.map(async (item) =>
          item.type === "text" && typeof item.text === "string" ? { ...item, text: await gate.maskOutput(item.text, scope) } : item,
        ),
      ) as Promise<ToolContent>;
    },
  };
  return wrapper;
}
