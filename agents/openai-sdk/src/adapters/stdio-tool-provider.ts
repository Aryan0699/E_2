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

const RPC_URL_KEY = /^RPC_URL_[1-9][0-9]*$/;

const PROTECTED_RUNTIME_ENV_KEYS = new Set([
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "CONSOLE_LOG_MODE",
  "NODE_ENV",
  "LOG_LEVEL",
  "LOG_PRETTY",
  "APP_DB_PATH",
  "VAULT_DB_PATH",
  "DB_KEY_BACKEND",
  "DB_KEY_DIR",
  "AUTOPAY_ENABLED",
  "AUTOPAY_MASTER_KEY_BACKEND",
  "AUTOPAY_MASTER_KEY_FILE",
  "HTTP_TIMEOUT_MS",
  "COINPAPRIKA_API_BASE_URL",
  "FIAT_FETCH_URL",
  "ETHERSCAN_API_URL",
  // API keys the tools read from process.env (fiat_fetch, get_abi, get_sol_code). Taken from the
  // host env only; opts.env cannot set them.
  "FIAT_FETCH",
  "ABI_FETCH",
  "ETHERSCAN_API_KEY",
  "FIREWALL_PROJECT_DIR",
  "FIREWALL_PYTHON_BIN",
  "FIREWALL_PRELOAD_MODEL",
  "FIREWALL_STARTUP_TIMEOUT_MS",
  "FIREWALL_REQUEST_TIMEOUT_MS",
  "FIREWALL_AUTO_DOWNLOAD_MODEL",
  "FIREWALL_MODEL_REVISION",
  "INPUT_GUARDRAILS_MODEL_PATH",
  "INPUT_GUARDRAILS_MODEL_REPOSITORY",
  "INPUT_GUARDRAILS_NER_BACKEND",
  "INPUT_GUARDRAILS_NER_MODEL_PATH",
  "INPUT_GUARDRAILS_NER_THRESHOLD",
  "INPUT_GUARDRAILS_DEVICE",
  "INPUT_GUARDRAILS_LOG_PATH",
  "INPUT_GUARDRAILS_INJ_USER_SUSPICIOUS",
  "INPUT_GUARDRAILS_INJ_USER_BLOCK",
  "INPUT_GUARDRAILS_INJ_EXTERNAL_SUSPICIOUS",
  "INPUT_GUARDRAILS_INJ_EXTERNAL_BLOCK",
  "SIMULATOR_ENABLED",
  "SIMULATOR_ANVIL_BIN",
  "SIMULATOR_CHAIN_ID",
  "SIMULATOR_TIMEOUT_MS",
  "SIMULATOR_MAX_SESSIONS",
  "SIMULATOR_SESSION_WAIT_MS",
  "SIMULATOR_SESSION_TIMEOUT_MS",
  "RAG_SERVICE_TOKEN",
  "MODEL_HOST_ACCESS_ENABLED",
  "CONTRACT_REVIEW_MODE",
  "CONTRACT_INTENT_CHECK",
  "CONTRACT_RAG_MAINNET",
  "CONTRACT_POLL_WAIT_MS",
]);

const OPTS_ALLOWED_HOST_KEYS = new Set([
  "MCP_HOST_USER_ID",
  "MCP_HOST_SESSION_ID",
  "MCP_HOST_WALLET_ID",
  "MCP_HOST_SOURCE",
  "MCP_HOST_ACCOUNT_ADDRESS",
  "MCP_HOST_ACCOUNT_TYPE",
  "MCP_HOST_CHAIN_ID",
]);

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Strips `--env-file*` flags so the MCP child never loads `.env` files directly. */
export function sanitizeMcpArgs(args: readonly string[]): string[] {
  const clean: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--env-file" || arg === "--env-file-if-exists") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--env-file=") || arg.startsWith("--env-file-if-exists=")) {
      continue;
    }
    clean.push(arg);
  }
  return clean;
}

/**
 * Builds the strict allowlisted environment for the MCP child process.
 * - `sourceEnv` supplies only protected runtime variables and validated `RPC_URL_<chainId>` endpoints.
 * - `optsEnv` may supply only `MCP_HOST_*` identity keys and validated `RPC_URL_<chainId>` endpoints,
 *   and cannot override protected runtime variables or inject arbitrary environment variables.
 */
export function buildMcpChildEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
  optsEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const key of PROTECTED_RUNTIME_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined && value !== "") childEnv[key] = value;
  }
  const forkUrl = sourceEnv["SIMULATOR_FORK_URL"]?.trim();
  if (forkUrl && isValidHttpUrl(forkUrl)) childEnv["SIMULATOR_FORK_URL"] = forkUrl;
  const ragUrl = sourceEnv["RAG_SERVICE_URL"]?.trim();
  if (ragUrl && isValidHttpUrl(ragUrl)) childEnv["RAG_SERVICE_URL"] = ragUrl;
  for (const [key, raw] of Object.entries(sourceEnv)) {
    if (!RPC_URL_KEY.test(key) || typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed && isValidHttpUrl(trimmed)) childEnv[key] = trimmed;
  }
  if (optsEnv) {
    for (const [key, raw] of Object.entries(optsEnv)) {
      if (typeof raw !== "string") continue;
      if (OPTS_ALLOWED_HOST_KEYS.has(key)) {
        if (raw !== "") childEnv[key] = raw;
      } else if (RPC_URL_KEY.test(key)) {
        const trimmed = raw.trim();
        if (trimmed && isValidHttpUrl(trimmed)) childEnv[key] = trimmed;
      }
    }
  }
  return childEnv;
}

export class StdioToolProvider implements ToolProvider {
  private readonly server: MCPServerStdio;
  private readonly allowed: Set<string>;

  constructor(opts: StdioToolProviderOptions) {
    if (opts.allowedTools.length === 0) throw new Error("StdioToolProvider needs a non-empty allowlist");
    this.allowed = new Set(opts.allowedTools);
    const toolFilter = createMCPToolStaticFilter({ allowed: opts.allowedTools });
    this.server = new MCPServerStdio({
      name: opts.name ?? "wallet-tools",
      command: opts.command,
      args: sanitizeMcpArgs(opts.args),
      cwd: path.resolve(opts.cwd),
      cacheToolsList: true,
      // The child compiles TypeScript via tsx on start (the SDK's 5 s default is too tight on cold starts), and
      // contract builds call an LLM and a compiler inside one tool call.
      clientSessionTimeoutSeconds: Number(process.env.MCP_CLIENT_TIMEOUT_SECONDS) || 1800,
      // callTool ignores the session timeout above and defaults to 60 s, which cancelled long contract builds.
      // Effectively unbounded (24 h; setTimeout caps at ~24.8 d). The user's Stop button still aborts via the abort signal.
      timeout: Number(process.env.MCP_TOOL_TIMEOUT_MS) || 24 * 60 * 60 * 1000,
      env: buildMcpChildEnv(process.env, opts.env),
      ...(toolFilter ? { toolFilter } : {}),
    });
  }

  async connect(): Promise<void> {
    await this.server.connect();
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
