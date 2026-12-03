import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { setTracingDisabled } from "@openai/agents";
import type { ChatAgentRuntime, CreateChatAgentRuntime } from "../../../../core/src/chat/agent-runtime.js";
import { loadConfig, type AppConfig } from "../config.js";
import { configureModelProvider } from "../adapters/model-provider.js";
import { configureRunnerPool } from "../adapters/runner-pool.js";
import { CoreDbStateStore } from "../adapters/core-db-store.js";
import { StdioToolProvider } from "../adapters/stdio-tool-provider.js";
import { createWalletAgent, type WalletAgent } from "../minimal/agent.js";
import { DEFAULT_TOOLS } from "../minimal/tools.js";
import { flowLog } from "../flow-log.js";
import { createReviewedExecution } from '../../../../core/src/transactions/reviewed-execution.js';
import { execute } from '../../../../core/src/db/index.js';

/** Shared wallet-runtime dependencies; each architecture owns its coordinator and extra agents. */
export interface RuntimeComponents {
  readonly config: AppConfig;
  readonly store: CoreDbStateStore;
  readonly agent: WalletAgent;
  readonly closeTools: () => Promise<void>;
  /** Host dependencies (reference gate, persistent event sink, execution) for architecture-specific wiring. */
  readonly deps: Parameters<CreateChatAgentRuntime>[0];
}

export interface RuntimeDefinition {
  readonly name: string;
  readonly createRuntime: (components: RuntimeComponents) => ChatAgentRuntime | Promise<ChatAgentRuntime>;
}

/** Configure common infrastructure without importing or selecting an architecture. */
export async function createConfiguredRuntime(
  deps: Parameters<CreateChatAgentRuntime>[0],
  definition: RuntimeDefinition,
): Promise<ChatAgentRuntime> {
  const { logger, references } = deps;
  if (!references) throw new Error("The wallet runtime requires core's authenticated reference gate.");
  const envFile = fileURLToPath(new URL("../../.env", import.meta.url));
  const env = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, "utf8")) : {};
  const config = loadConfig({
    ...env, STORE: "core-db",
    MCP_ALLOWED_TOOLS: env.MCP_ALLOWED_TOOLS?.trim() || DEFAULT_TOOLS.join(","),
  });
  // Chat always uses the reviewed workflow: the private queue is prepared only through simulate_transaction,
  // and the host publishes approved sends. Legacy propose_transaction / host-only execute_txn are never model tools.
  if (!config.mcp.allowedTools.includes('simulate_transaction')) config.mcp.allowedTools.push('simulate_transaction');
  config.mcp.allowedTools = [...new Set(config.mcp.allowedTools)].filter((name) => name !== 'propose_transaction' && name !== 'execute_txn');
  const agentTools = [...config.mcp.allowedTools];
  // Host identity always comes from the authenticated chat turn, never CLI fallback env.
  config.mcp.env = {};
  setTracingDisabled(true);
  const serverKey = configureModelProvider(config);
  // Users who saved their own model key (Settings → API keys) run on it; everyone else on the server client above.
  configureRunnerPool({ ...(deps.credentials ? { lookup: deps.credentials.model } : {}), defaultApi: config.openai.api, serverKey });
  const store = new CoreDbStateStore({ coreRoot: config.store.coreRoot, ownsDatabase: false });
  execute("UPDATE transaction_attempts SET status = 'abandoned', updated_at = ? WHERE root_run_id IS NULL AND status IN ('simulating', 'reviewing', 'approved')", [Date.now()]);
  const tools = new StdioToolProvider(config.mcp);
  try {
    await tools.connect();
    const available = new Set((await tools.listTools()).map((t) => t.name));
    const missing = config.mcp.allowedTools.filter((t) => !available.has(t));
    if (missing.length) throw new Error(`Configured MCP tools are unavailable: ${missing.join(", ")}`);
    const server = tools.servers()[0];
    if (!server) throw new Error("No MCP server connected");
    const agent = createWalletAgent({
      model: config.openai.model, maxTurns: config.executor.maxTurns,
      maxTokensPerTurn: config.executor.maxTokensPerTurn, server, references, allowedTools: agentTools,
      workflowFor: (input) => createReviewedExecution(input.host, input.taskId ?? input.host.turnId, { rootRunId: input.workflow?.rootId }),
    });
    const modelTools = agentTools;
    const runtime = await definition.createRuntime({ store, agent, config, closeTools: () => tools.close(), deps });
    // The architecture name travels with every turn's telemetry (core records it at turn start).
    (runtime as { name?: string }).name ??= definition.name;
    logger.info({ runtime: definition.name, model: config.openai.model, tools: modelTools }, "chat agent runtime ready");
    flowLog(definition.name, undefined, "ready", { model: config.openai.model, api: config.openai.api, tools: modelTools.length });
    return runtime;
  } catch (error) {
    await tools.close();
    store.close();
    throw error;
  }
}
