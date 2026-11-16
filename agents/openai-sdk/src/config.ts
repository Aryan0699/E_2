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
  MCP_ALLOWED_TOOLS: csv.default(["read_chain", "get_abi", "get_sol_code", "fiat_fetch"]),

  STORE: z.enum(["memory", "sqlite", "core-db"]).default("core-db"),
  SQLITE_PATH: z.string().min(1).default("./data/agent.db"),
  // core/ folder (relative to this package). STORE=core-db reads core/.env from here.
  CORE_ROOT: z.string().min(1).default("../../core"),
  HISTORY_LIMIT: z.coerce.number().int().min(0).max(100).default(10),

  EXECUTOR_MAX_TURNS: z.coerce.number().int().min(1).max(50).default(6),
  PLANNER_MAX_STEPS: z.coerce.number().int().min(1).max(20).default(6),

  // A run waiting for the user's answer expires after this long (checked on the next message).
  CLARIFY_TTL_MS: z.coerce.number().int().min(10_000).default(180_000),
  // Distinct questions one run may ask before it is cancelled.
  CLARIFY_MAX_QUESTIONS: z.coerce.number().int().min(1).max(5).default(2),
});

export interface AppConfig {
  openai: { apiKey: string; model: string; baseURL: string | null; api: "responses" | "chat_completions" };
  mcp: { command: string; args: string[]; cwd: string; allowedTools: string[] };
  store: { kind: "memory" | "sqlite" | "core-db"; sqlitePath: string; coreRoot: string; historyLimit: number };
  executor: { maxTurns: number };
  planner: { maxSteps: number };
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
    mcp: { command: e.MCP_COMMAND, args: e.MCP_ARGS, cwd: path.resolve(PACKAGE_ROOT, e.MCP_CWD), allowedTools: e.MCP_ALLOWED_TOOLS },
    store: { kind: e.STORE, sqlitePath: path.resolve(PACKAGE_ROOT, e.SQLITE_PATH), coreRoot: path.resolve(PACKAGE_ROOT, e.CORE_ROOT), historyLimit: e.HISTORY_LIMIT },
    executor: { maxTurns: e.EXECUTOR_MAX_TURNS },
    planner: { maxSteps: e.PLANNER_MAX_STEPS },
    clarify: { ttlMs: e.CLARIFY_TTL_MS, maxQuestions: e.CLARIFY_MAX_QUESTIONS },
  };
}

export function requireApiKey(config: AppConfig): void {
  if (!config.openai.apiKey) {
    throw new Error("OPENAI_API_KEY is not set (copy .env.example to .env and fill it in)");
  }
}
