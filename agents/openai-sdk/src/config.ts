// config.ts
// The only reader of process.env. Everything else receives a typed AppConfig.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// agents/openai-sdk/ — relative paths in config resolve against this, not the shell cwd.
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

const csv = z
  .string()
  .default("")
  .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));

const jsonStringArray = z
  .string()
  .default("[]")
  .transform((s, ctx) => {
    try {
      const v: unknown = JSON.parse(s);
      if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
    } catch {
      /* fall through */
    }
    ctx.addIssue({ code: "custom", message: "must be a JSON array of strings" });
    return z.NEVER;
  });

const EnvSchema = z.object({
  OPENAI_API_KEY: z.string().default(""),
  OPENAI_MODEL: z.string().min(1).default("gpt-5-mini"),
  // Any OpenAI-compatible server, e.g. https://api.groq.com/openai/v1. Empty = OpenAI.
  OPENAI_BASE_URL: z.string().url().optional(),
  // Most compatible providers only implement Chat Completions.
  OPENAI_API: z.enum(["responses", "chat_completions"]).optional(),

  MCP_COMMAND: z.string().min(1).default("node"),
  MCP_ARGS: jsonStringArray.default(["--env-file-if-exists=.env", "--import", "tsx", "src/mcp/server.ts"]),
  MCP_CWD: z.string().default("../../core"),
  // Unset = the runtime's DEFAULT_TOOLS (minimal/tools.ts). Set only to narrow the list.
  MCP_ALLOWED_TOOLS: csv.default(["build_txn", "build_smart_txn", "swap_tokens", "get_sol_code", "resolve", "fiat_fetch", "lookup_token", "to_base_units", "reference_calculator", "get_abi", "read_chain", "extract", "simulate_transaction", "execution_status", "simulation_result", "execution_transactions"]),

  // Trusted identity for the transaction tools (propose/simulate_transaction, simulation_result, execution_status,
  // execution_transactions). Forwarded to the MCP server's environment, never shown to the model. Without a user id
  // those tools stay disabled on the server. The CLI fills MCP_HOST_SESSION_ID with its own session when unset.
  MCP_HOST_USER_ID: z.string().max(1024).optional(),
  MCP_HOST_SESSION_ID: z.string().max(1024).optional(),
  MCP_HOST_WALLET_ID: z.string().max(1024).optional(),
  MCP_HOST_SOURCE: z.string().max(64).optional(),
  MCP_HOST_ACCOUNT_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  MCP_HOST_ACCOUNT_TYPE: z.enum(["eoa", "simple", "kernel"]).optional(),
  MCP_HOST_CHAIN_ID: z.coerce.number().int().positive().safe().optional(),

  STORE: z.enum(["memory", "sqlite", "core-db"]).default("core-db"),
  SQLITE_PATH: z.string().min(1).default("./data/agent.db"),
  // core/ folder (relative to this package). STORE=core-db reads core/.env from here.
  CORE_ROOT: z.string().min(1).default("../../core"),
  HISTORY_LIMIT: z.coerce.number().int().min(0).max(100).default(10),

  EXECUTOR_MAX_TURNS: z.coerce.number().int().min(1).max(50).default(6),
  // Hard cap on model tokens (input + output) spent by one chat turn; the run is aborted once exceeded.
  MODEL_MAX_TOKENS_PER_TURN: z.coerce.number().int().min(1000).default(100_000),
  PLANNER_MAX_STEPS: z.coerce.number().int().min(1).max(20).default(6),
  // Planned runtime: the planner call's own token cap, and the whole workflow's cap (planner + every stage + reviews).
  PLANNER_MAX_TOKENS: z.coerce.number().int().min(1000).default(20_000),
  WORKFLOW_MAX_TOKENS: z.coerce.number().int().min(1000).default(300_000),

  // A run waiting for the user's answer expires after this long (checked on the next message).
  CLARIFY_TTL_MS: z.coerce.number().int().min(10_000).default(300_000),
  // Distinct questions one run may ask before it is cancelled.
  CLARIFY_MAX_QUESTIONS: z.coerce.number().int().min(1).max(10).default(5),
});

export interface AppConfig {
  openai: { apiKey: string; model: string; baseURL: string | null; api: "responses" | "chat_completions" };
  /** env: host identity for the MCP server process (MCP_HOST_*); empty when not configured. */
  mcp: { command: string; args: string[]; cwd: string; allowedTools: string[]; env: Record<string, string> };
  store: { kind: "memory" | "sqlite" | "core-db"; sqlitePath: string; coreRoot: string; historyLimit: number };
  executor: { maxTurns: number; maxTokensPerTurn: number };
  planner: { maxSteps: number; maxTokens: number; workflowMaxTokens: number };
  clarify: { ttlMs: number; maxQuestions: number };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // `FOO=` in .env means "not set": drop blank values so the defaults apply.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ""));
  const e = EnvSchema.parse(cleaned);
  // An empty allowlist would make the SDK filter allow *everything*. Refuse to start instead.
  if (e.MCP_ALLOWED_TOOLS.length === 0) {
    throw new Error("MCP_ALLOWED_TOOLS is empty; refusing to start with no tool allowlist");
  }
  return {
    openai: {
      apiKey: e.OPENAI_API_KEY,
      model: e.OPENAI_MODEL,
      baseURL: e.OPENAI_BASE_URL ?? null,
      api: e.OPENAI_API ?? (e.OPENAI_BASE_URL ? "chat_completions" : "responses"),
    },
    mcp: {
      command: e.MCP_COMMAND,
      args: e.MCP_ARGS,
      cwd: path.resolve(PACKAGE_ROOT, e.MCP_CWD),
      allowedTools: e.MCP_ALLOWED_TOOLS,
      env: hostEnv(e),
    },
    store: { kind: e.STORE, sqlitePath: path.resolve(PACKAGE_ROOT, e.SQLITE_PATH), coreRoot: path.resolve(PACKAGE_ROOT, e.CORE_ROOT), historyLimit: e.HISTORY_LIMIT },
    executor: { maxTurns: e.EXECUTOR_MAX_TURNS, maxTokensPerTurn: e.MODEL_MAX_TOKENS_PER_TURN },
    planner: { maxSteps: e.PLANNER_MAX_STEPS, maxTokens: e.PLANNER_MAX_TOKENS, workflowMaxTokens: e.WORKFLOW_MAX_TOKENS },
    clarify: { ttlMs: e.CLARIFY_TTL_MS, maxQuestions: e.CLARIFY_MAX_QUESTIONS },
  };
}

const HOST_KEYS = [
  "MCP_HOST_USER_ID",
  "MCP_HOST_SESSION_ID",
  "MCP_HOST_WALLET_ID",
  "MCP_HOST_SOURCE",
  "MCP_HOST_ACCOUNT_ADDRESS",
  "MCP_HOST_ACCOUNT_TYPE",
  "MCP_HOST_CHAIN_ID",
] as const;

function hostEnv(e: z.infer<typeof EnvSchema>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of HOST_KEYS) {
    const value = e[key];
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

/** The config for one chat session: the MCP server is told which session its transaction tools act for. */
export function withHostSession(config: AppConfig, sessionId: string): AppConfig {
  if (!config.mcp.env["MCP_HOST_USER_ID"] || config.mcp.env["MCP_HOST_SESSION_ID"]) return config;
  return { ...config, mcp: { ...config.mcp, env: { ...config.mcp.env, MCP_HOST_SESSION_ID: sessionId } } };
}

export function requireApiKey(config: AppConfig): void {
  if (!config.openai.apiKey) {
    throw new Error("OPENAI_API_KEY is not set (copy .env.example to .env and fill it in)");
  }
}
