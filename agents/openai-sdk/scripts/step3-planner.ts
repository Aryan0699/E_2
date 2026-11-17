// Step 3 test: the Planner alone, on a handful of prompt shapes.
import { loadConfig } from "../src/config.js";
import { configureModelProvider } from "../src/adapters/model-provider.js";
import { StdioToolProvider } from "../src/adapters/stdio-tool-provider.js";
import { createPlanner, capabilitySummary } from "../src/agent/planner.js";

const config = loadConfig();
configureModelProvider(config);
const tools = new StdioToolProvider(config.mcp);
await tools.connect();
const toolList = await tools.listTools();
await tools.close(); // the planner never touches tools
console.error("[step3] capabilities:\n" + capabilitySummary(toolList));

const planner = createPlanner({ model: config.openai.model, tools: toolList, maxSteps: config.planner.maxSteps });
const prompts = [
  ["single task", "What's the balance of 0x1111111111111111111111111111111111111111?"],
  ["two dependent", "Get the balance of 0x1111111111111111111111111111111111111111, then tell me whether 0x2222222222222222222222222222222222222222 has more."],
  ["grouped", "Check balances of 0xaaa1 and 0xbbb2 on mainnet."],
  ["no-tool", "What is a wei?"],
  ["impossible", "Send 2 ETH to 0x3333333333333333333333333333333333333333."],
  ["greeting", "hi!"],
] as const;

for (const [label, p] of prompts) {
  try {
    const plan = await planner.plan({ request: p, history: [], clarifications: [], pending: null });
    console.error(`\n[step3:${label}] ${p}\n${JSON.stringify(plan, null, 2)}`);
  } catch (e) {
    console.error(`\n[step3:${label}] PLANNER ERROR: ${(e as Error).message}`);
  }
}
