// Step 4 test: full flow with the in-memory store, printing every stage.
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/index.js";
import { InMemoryStateStore } from "../src/adapters/in-memory-store.js";
import { printEvent, printToolEvents } from "../src/cli.js";

const store = new InMemoryStateStore();
const app = await createApp(loadConfig(), { store, onEvent: printEvent, tools: printToolEvents });
try {
  for (const q of [
    "What's the balance of 0x1111111111111111111111111111111111111111?",
    "Compare the balances of 0x1111111111111111111111111111111111111111 and 0x2222222222222222222222222222222222222222 and tell me which is larger.",
    "What is a wei?",
    "Send 1 ETH to 0x2222222222222222222222222222222222222222",
  ]) {
    console.error(`\n=== ${q}`);
    const t = await app.orchestrator.handle("step4", q);
    console.error(`=== status=${t.status}\n${t.answer}`);
  }
  console.error("\n[step4] stored runs:", JSON.stringify([...store.runs.values()].map((r) => ({ q: r.userMessage, status: r.status, steps: [...r.steps.keys()] })), null, 2));
} finally {
  await app.close();
}
