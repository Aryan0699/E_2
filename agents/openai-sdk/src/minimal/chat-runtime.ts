import { getConfig as getCoreConfig } from "../../../../core/src/config/env.js";
import { randomUUID } from "node:crypto";
import { getExecutionTicket } from "../../../../core/src/repositories/execution-tickets/index.js";
import { HttpError } from "../../../../core/src/http/errors.js";
import type { SwapContinuationResult } from "../../../../core/src/repositories/swap-continuations.repository.js";
import { HOST_META_KEY } from "../adapters/resolving-mcp-server.js";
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
import { DEFAULT_TOOLS, contentValue, object } from "./tools.js";
import { flowLog } from "../flow-log.js";

export const createChatAgentRuntime: CreateChatAgentRuntime = async ({ logger, references }) => {
  if (!references) throw new Error("The minimal wallet runtime requires core's authenticated reference gate.");
  const envFile = fileURLToPath(new URL("../../.env", import.meta.url));
  const env = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, "utf8")) : {};
  const config = loadConfig({
    ...env, STORE: "core-db",
    MCP_ALLOWED_TOOLS: env.MCP_ALLOWED_TOOLS?.trim() || DEFAULT_TOOLS.join(","),
  });
  config.mcp.allowedTools = [...new Set(config.mcp.allowedTools)];
  // Host identity always comes from the authenticated chat turn, never CLI fallback env.
  config.mcp.env = {};
  setTracingDisabled(true);
  configureModelProvider(config);
  const store = new CoreDbStateStore({ coreRoot: config.store.coreRoot, ownsDatabase: false });
  const tools = new StdioToolProvider({ ...config.mcp, callTimeoutSeconds: Math.ceil(getCoreConfig().chat.runTimeoutMs / 1000) });
  try {
    await tools.connect();
    const available = new Set((await tools.listTools()).map((t) => t.name));
    const missing = config.mcp.allowedTools.filter((t) => !available.has(t));
    if (missing.length) throw new Error(`Configured MCP tools are unavailable: ${missing.join(", ")}`);
    const server = tools.servers()[0];
    if (!server) throw new Error("No MCP server connected");
    const agent = createWalletAgent({
      model: config.openai.model, maxTurns: config.executor.maxTurns,
      maxTokensPerTurn: config.executor.maxTokensPerTurn, server, references, allowedTools: config.mcp.allowedTools,
    });
    logger.info({ runtime: "minimal-wallet", model: config.openai.model, tools: config.mcp.allowedTools }, "chat agent runtime ready");
    flowLog("minimal-wallet", undefined, "ready", { model: config.openai.model, api: config.openai.api, tools: config.mcp.allowedTools.length });
    return {
      ...createMinimalRuntime({ store, agent, historyLimit: config.store.historyLimit, clarify: config.clarify, close: () => tools.close() }),
      async continueSwap(approvalTicketId, caller) {
        const ticket = getExecutionTicket(approvalTicketId);
        if (!ticket || ticket.userId !== caller.userId || ticket.account.address.toLowerCase() !== caller.walletAddress.toLowerCase()) {
          throw new HttpError(404, "TICKET_NOT_FOUND", "Approval ticket not found");
        }
        if (!config.mcp.allowedTools.includes("continue_swap")) {
          throw new HttpError(503, "SWAP_CONTINUATION_DISABLED", "Swap continuation is unavailable");
        }
        const content = await server.callTool("continue_swap", { approvalTicketId }, {
          [HOST_META_KEY]: {
            userId: caller.userId, chatSessionId: ticket.sessionId, walletAddress: caller.walletAddress,
            walletChainId: ticket.chainId, turnId: randomUUID(),
          },
        }, { signal: AbortSignal.timeout(getCoreConfig().chat.runTimeoutMs) });
        const result = object(contentValue(content));
        if (result.error) {
          const error = object(result.error);
          return { status: "failed", message: typeof error.message === "string" ? error.message : "Swap preparation failed" };
        }
        if (!["ready", "preparing", "failed"].includes(String(result.status))) {
          return { status: "failed", message: "The swap tool returned an unexpected result. Check Activity before retrying." };
        }
        return result as unknown as SwapContinuationResult;
      },
    };
  } catch (error) {
    await tools.close();
    store.close();
    throw error;
  }
};
