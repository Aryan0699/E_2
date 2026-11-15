// Step 1 test: config loads and one plain Agent call returns text.
import { Agent, run } from "@openai/agents";
import { loadConfig } from "../src/config.js";
import { configureModelProvider } from "../src/adapters/model-provider.js";

const config = loadConfig();
configureModelProvider(config);

const agent = new Agent({ name: "Hello", instructions: "Reply in one short sentence.", model: config.openai.model });
const result = await run(agent, "Say hello and name the model family you are.");
console.error("[step1] model:", config.openai.model);
console.log(result.finalOutput);
