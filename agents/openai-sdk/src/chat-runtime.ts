// chat-runtime.ts
// This runtime, packaged for core's HTTP server. Core loads this file with a dynamic import
// (CHAT_AGENT_MODULE) and talks to it only through the port in core/src/chat/agent-runtime.ts.
//
// Runs in the server's process, so:
// - config comes from agents/openai-sdk/.env, never from the server's process.env;
// - the app DB connection belongs to the server (ownsDatabase: false);
// - tracing is switched off explicitly (it would upload prompts to OpenAI);
// - every turn carries its own event sink, signal and host, so concurrent users never mix.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { setTracingDisabled } from "@openai/agents";
import type {
  ChatAgentRuntime,
  ChatEvent,
  ChatTurn,
  CreateChatAgentRuntime,
} from "../../../core/src/chat/agent-runtime.js";
import { loadConfig } from "./config.js";
import { createApp } from "./index.js";
import { CoreDbStateStore } from "./adapters/core-db-store.js";
import { CANCEL_COMMAND, type OrchestratorEvent, type TurnResult } from "./orchestrator.js";
import { errorFields, flowLog } from "./flow-log.js";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Maps agent events to the stage-only events the client may see (no text, no tool output). */
function eventMapper(onEvent: (e: ChatEvent) => void): (e: OrchestratorEvent) => void {
  let total = 0;
  const indexOf = new Map<string, number>();
  return (e) => {
    switch (e.type) {
      case "planning":
        return onEvent({ type: "planning" });
      case "plan":
        total = e.plan.steps.length;
        return onEvent({ type: "planned", steps: total });
      case "step_start":
        indexOf.set(e.step.id, e.index);
        return onEvent({ type: "step", index: e.index, total: e.total, state: "started" });
      case "step_end":
        return onEvent({
          type: "step",
          index: indexOf.get(e.step.id) ?? 0,
          total,
          state: e.result.status === "success" ? "succeeded" : "failed",
        });
      case "answering":
        return onEvent({ type: "answering" });
      case "resumed":
        return onEvent({ type: "resumed" });
      case "expired":
        return onEvent({ type: "previous_question_expired" });
      case "ticket_ready":
        return onEvent({ type: "ticket_ready", ticketId: e.ticketId });
      // waiting / reask / cancelled: the turn's result says it.
    }
  };
}

function toChatTurn(r: TurnResult): ChatTurn {
  return { status: r.status, runId: r.runId, text: r.answer };
}

export const createChatAgentRuntime: CreateChatAgentRuntime = async ({ logger, references }) => {
  const envFile = path.join(PACKAGE_ROOT, ".env");
  const env = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, "utf8")) : {};
  const config = loadConfig({ ...env, STORE: "core-db" });
  setTracingDisabled(true);

  const store = new CoreDbStateStore({ coreRoot: config.store.coreRoot, ownsDatabase: false });
  // Log resolve's model-visible result; other tool results remain size-only.
  const toolLog = logger.child({ module: "chat.tools" });
  const app = await createApp(config, {
    store,
    ...(references ? { references } : {}),
    tools: {
      onToolStart: (tool, args) => toolLog.info({ tool, argBytes: args.length }, "tool call started"),
      onToolEnd: (tool, result) => {
        if (tool === "resolve") {
          toolLog.info({ tool, result }, "resolve tool output");
        } else {
          toolLog.info({ tool, resultBytes: result.length }, "tool call finished");
        }
      },
    },
  });
  logger.info({ model: config.openai.model, tools: config.mcp.allowedTools, references: Boolean(references) }, "chat agent runtime ready");
  flowLog("planner-executor", undefined, "ready", { model: config.openai.model, api: config.openai.api, tools: new Set(config.mcp.allowedTools).size });

  const runtime: ChatAgentRuntime = {
    async handle(text, host, { signal, onEvent }) {
      const started = Date.now();
      flowLog("planner-executor", host, "turn.start");
      const mapped = eventMapper(onEvent);
      try {
        const result = await app.orchestrator.handle(host.chatSessionId, text, {
          signal,
          onEvent: (event) => {
            flowLog("planner-executor", host, event.type, {
              ...(event.type === "plan" ? { steps: event.plan.steps.length } : {}),
              ...(event.type === "step_start" ? { step: event.step.id, index: event.index + 1, total: event.total } : {}),
              ...(event.type === "step_end" ? { step: event.step.id, status: event.result.status, ms: event.ms } : {}),
            });
            mapped(event);
          },
          host: {
            userId: host.userId,
            chatSessionId: host.chatSessionId,
            turnId: host.turnId,
            firewall: host.firewall,
            ...(host.walletAddress ? { walletAddress: host.walletAddress } : {}),
            ...(host.walletChainId !== undefined ? { walletChainId: host.walletChainId } : {}),
            ...(host.allowedChains ? { allowedChains: host.allowedChains } : {}),
          },
        });
        flowLog("planner-executor", host, "turn.result", { status: result.status, ms: Date.now() - started });
        return toChatTurn(result);
      } catch (error) {
        flowLog("planner-executor", host, "turn.error", { ...errorFields(error), ms: Date.now() - started });
        throw error;
      }
    },

    async cancelWaiting({ userId, chatSessionId }) {
      if (!store.getWaitingRun(chatSessionId)) return null;
      const result = await app.orchestrator.handle(chatSessionId, CANCEL_COMMAND, { host: { userId, chatSessionId } });
      return toChatTurn(result);
    },

    history(chatSessionId, limit) {
      return store
        .loadRecentMessages(chatSessionId, limit)
        .map((m) => ({ role: m.role, content: m.content, createdAt: m.createdAt }));
    },

    async close() {
      await app.close(); // the MCP child; the store leaves the shared DB open
    },
  };
  return runtime;
};
