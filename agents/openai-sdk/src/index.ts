// index.ts — composition root. The only place that picks concrete adapters.

import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "./config.js";
import { configureModelProvider } from "./adapters/model-provider.js";
import type { StateStore } from "./ports/state-store.js";
import type { ToolProvider } from "./ports/tool-provider.js";
import { StdioToolProvider } from "./adapters/stdio-tool-provider.js";
import { withHostMeta, withReferenceGate } from "./adapters/resolving-mcp-server.js";
import type { ReferenceGate } from "../../../core/src/chat/agent-runtime.js";
import { InMemoryStateStore } from "./adapters/in-memory-store.js";
import { LocalSqliteStore } from "./adapters/local-sqlite-store.js";
import { CoreDbStateStore } from "./adapters/core-db-store.js";
import { createPlanner } from "./agent/planner.js";
import { createExecutor, type ToolEvents } from "./agent/executor.js";
import { createAnswerer } from "./agent/answerer.js";
import { lookupTokenTool, TOKEN_REGISTRY_INFO } from "./registry/tokens.js";
import { Orchestrator, type OrchestratorEvent } from "./orchestrator.js";

export function createStore(config: AppConfig): StateStore {
  switch (config.store.kind) {
    case "memory":
      return new InMemoryStateStore();
    case "sqlite":
      return new LocalSqliteStore(config.store.sqlitePath);
    case "core-db":
      return new CoreDbStateStore({ coreRoot: config.store.coreRoot });
  }
}

/**
 * The Executor's tool servers. Every call carries the turn's signed-in user to the tool server (withHostMeta), and
 * goes through the reference gate when one is given.
 */
function executorServers(tools: ToolProvider, references: ReferenceGate | undefined) {
  return tools.servers().map((s) => {
    const withHost = withHostMeta(s);
    return references ? withReferenceGate(withHost, references) : withHost;
  });
}

export interface App {
  orchestrator: Orchestrator;
  store: StateStore;
  tools: ToolProvider;
  close(): Promise<void>;
}

export async function createApp(
  config: AppConfig,
  hooks: {
    onEvent?: (e: OrchestratorEvent) => void;
    tools?: ToolEvents;
    store?: StateStore;
    /** Server mode: resolve placeholders in tool calls through core's vault (see resolving-mcp-server.ts). */
    references?: ReferenceGate;
  } = {}
): Promise<App> {
  configureModelProvider(config);
  const store = hooks.store ?? createStore(config);
  const tools = new StdioToolProvider(config.mcp);
  await tools.connect();
  const model = config.openai.model;

  const orchestrator = new Orchestrator({
    store,
    planner: createPlanner({ model, tools: [...(await tools.listTools()), TOKEN_REGISTRY_INFO], maxSteps: config.planner.maxSteps }),
    executor: createExecutor({ model, mcpServers: executorServers(tools, hooks.references), tools: [lookupTokenTool], maxTurns: config.executor.maxTurns, ...(hooks.tools ? { events: hooks.tools } : {}) }),
    answerer: createAnswerer({ model }),
    historyLimit: config.store.historyLimit,
    clarify: config.clarify,
    ...(hooks.onEvent ? { onEvent: hooks.onEvent } : {}),
  });

  return {
    orchestrator,
    store,
    tools,
    async close() {
      await tools.close();
      store.close();
    },
  };
}

// `npm start -- --session <id>` → terminal CLI
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { runCli } = await import("./cli.js");
  await runCli(loadConfig(), process.argv.slice(2), createApp);
}
