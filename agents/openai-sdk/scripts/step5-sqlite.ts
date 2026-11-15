// Step 5 test: SQLite persistence + a follow-up that depends on the previous turn.
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/index.js";
import { printEvent, printToolEvents } from "../src/cli.js";

const config = loadConfig({ ...process.env, STORE: "sqlite" });
const session = `step5-${Date.now()}`;
const app = await createApp(config, { onEvent: printEvent, tools: printToolEvents });
try {
  for (const q of [
    "I have two wallets: 0x1111111111111111111111111111111111111111 and 0x2222222222222222222222222222222222222222. What's the balance of the first one?",
    "What about the other wallet?",
  ]) {
    console.error(`\n=== ${q}`);
    console.error((await app.orchestrator.handle(session, q)).answer);
  }
} finally {
  await app.close();
}

const db = new Database(config.store.sqlitePath, { readonly: true });
console.error("\n[step5] messages:", db.prepare("SELECT role, substr(content,1,80) c FROM agent_messages WHERE session_id=? ORDER BY id").all(session));
console.error("[step5] steps:", db.prepare("SELECT s.step_id, s.status, substr(s.task,1,70) task FROM agent_steps s JOIN agent_runs r ON r.id=s.run_id WHERE r.session_id=? ORDER BY r.started_at, s.position").all(session));
db.close();
