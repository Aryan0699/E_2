import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { setTracingDisabled } from "@openai/agents";
import type { CreateChatAgentRuntime } from "../../../../core/src/chat/agent-runtime.js";
import { loadConfig } from "../config.js";
import { configureModelProvider } from "../adapters/model-provider.js";
import { CoreDbStateStore } from "../adapters/core-db-store.js";
import { StdioToolProvider } from "../adapters/stdio-tool-provider.js";
import { createWalletAgent } from "./agent.js";
import { createMinimalRuntime } from "./runtime.js";
import { DEFAULT_TOOLS } from "./tools.js";
import { flowLog } from "../flow-log.js";
import { createReviewedExecution } from '../../../../core/src/transactions/reviewed-execution.js';
import { execute } from '../../../../core/src/db/index.js';

export const createChatAgentRuntime: CreateChatAgentRuntime = async ({ logger, references }) => {
  if (!references) throw new Error("The minimal wallet runtime requires core's authenticated reference gate.");
  const envFile = fileURLToPath(new URL("../../.env", import.meta.url));
  const env = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, "utf8")) : {};
  const config = loadConfig({
    ...env, STORE: "core-db",
    MCP_ALLOWED_TOOLS: env.MCP_ALLOWED_TOOLS?.trim() || DEFAULT_TOOLS.join(","),
  });
  if (config.mcp.allowedTools.includes('propose_transaction') && !config.mcp.allowedTools.includes('simulate_transaction')) config.mcp.allowedTools.push('simulate_transaction');
  config.mcp.allowedTools = [...new Set(config.mcp.allowedTools)];
  const agentTools = [...config.mcp.allowedTools];
  // execute_txn is a trusted host tool; it never asks the MCP child to choose a simulation.
  config.mcp.allowedTools = config.mcp.allowedTools.filter((name) => name !== 'execute_txn');
  // Host identity always comes from the authenticated chat turn, never CLI fallback env.
  config.mcp.env = {};
  setTracingDisabled(true);
  configureModelProvider(config);
  const store = new CoreDbStateStore({ coreRoot: config.store.coreRoot, ownsDatabase: false });
  execute("UPDATE transaction_attempts SET status = 'abandoned', updated_at = ? WHERE status IN ('simulating', 'reviewing', 'approved')", [Date.now()]);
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
      workflowFor: (input) => createReviewedExecution(input.host, input.taskId ?? input.host.turnId),
    });
    const modelTools = [...new Set(agentTools.filter((name) => name !== 'propose_transaction' && name !== 'execute_txn'))];
    logger.info({ runtime: "minimal-wallet", model: config.openai.model, tools: modelTools }, "chat agent runtime ready");
    flowLog("minimal-wallet", undefined, "ready", { model: config.openai.model, api: config.openai.api, tools: modelTools.length });
    return createMinimalRuntime({ store, agent, historyLimit: config.store.historyLimit, clarify: config.clarify, close: () => tools.close() });
  } catch (error) {
    await tools.close();
    store.close();
    throw error;
  }
};
