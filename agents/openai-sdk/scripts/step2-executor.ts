// Step 2 test: the Executor alone reads a balance with the real MCP tools.
import { loadConfig } from "../src/config.js";
import { configureModelProvider } from "../src/adapters/model-provider.js";
import { StdioToolProvider } from "../src/adapters/stdio-tool-provider.js";
import { createExecutor } from "../src/agent/executor.js";

const config = loadConfig();
configureModelProvider(config);
const tools = new StdioToolProvider(config.mcp);
await tools.connect();
try {
  const executor = createExecutor({
    model: config.openai.model,
    mcpServers: tools.servers(),
    maxTurns: config.executor.maxTurns,
    events: {
      onToolStart: (n, a) => console.error(`  [tool] → ${n} ${a}`),
      onToolEnd: (n, r) => console.error(`  [tool] ← ${n} ${r.slice(0, 200)}`),
    },
  });
  for (const task of [
    "Get the balance of 0x1234567890abcdef1234567890abcdef12345678",
    "Send 1 ETH to 0xabc", // must fail: no write tool is visible
  ]) {
    console.error(`\n[step2] ${task}`);
    console.error(JSON.stringify(await executor.execute({ task, context: null, clarifications: [], pending: null }), null, 2));
  }
} finally {
  await tools.close();
}
