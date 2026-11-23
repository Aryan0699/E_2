// cli.ts — readline loop. Status lines go to stderr; answers to stdout.

import readline from "node:readline/promises";
import { randomUUID } from "node:crypto";
import { withHostSession, type AppConfig } from "./config.js";
import type { OrchestratorEvent } from "./orchestrator.js";
import type { ToolEvents } from "./agent/executor.js";
import type { App } from "./index.js";

const clip = (s: string, n = 160) => (s.length > n ? s.slice(0, n) + "…" : s).replace(/\s+/g, " ");

export function printEvent(e: OrchestratorEvent): void {
  switch (e.type) {
    case "planning":
      return console.error("[planner] thinking…");
    case "plan":
      if (e.plan.direct_answer !== null) return console.error("[planner] direct answer (no tools)");
      console.error(`[planner] goal: ${e.plan.goal}`);
      for (const s of e.plan.steps) {
        console.error(`[planner]   ${s.id}: ${s.task}${s.depends_on.length ? `  (after ${s.depends_on.join(", ")})` : ""}`);
      }
      return;
    case "step_start":
      return console.error(`[executor] ${e.step.id} (${e.index + 1}/${e.total}) running…`);
    case "step_end":
      return console.error(
        `[executor] ${e.step.id} ${e.result.status} in ${e.ms}ms: ${clip(e.result.output ?? e.result.error ?? "")}`
      );
    case "answering":
      return console.error("[answer] writing final answer…");
    case "waiting":
      return console.error(`[waiting] ${e.kind} (question ${e.questionsAsked}) — answer below, or type /cancel`);
    case "resumed":
      return console.error(`[resumed] ${e.kind}${e.stepId ? ` at ${e.stepId}` : ""}`);
    case "reask":
      return console.error(`[waiting] reply judged "${e.verdict}" (re-ask ${e.count})`);
    case "expired":
      return console.error(`[expired] previous question timed out after ${Math.round(e.waitedMs / 1000)}s; treating this as a new request`);
    case "cancelled":
      return console.error(`[cancelled] ${e.reason}`);
  }
}

export const printToolEvents: ToolEvents = {
  onToolStart: (name, args) => console.error(`[tool] → ${name} ${clip(args)}`),
  onToolEnd: (name, result) => console.error(`[tool] ← ${name} ${clip(result)}`),
};

function parseSession(argv: string[]): string {
  const i = argv.findIndex((a) => a === "--session" || a === "-s");
  return (i >= 0 ? argv[i + 1] : undefined) ?? `s-${randomUUID().slice(0, 8)}`;
}

type CreateApp = (
  config: AppConfig,
  hooks: { onEvent: (e: OrchestratorEvent) => void; tools: ToolEvents }
) => Promise<App>;

export async function runCli(config: AppConfig, argv: string[], createApp: CreateApp): Promise<void> {
  const sessionId = parseSession(argv);
  const app = await createApp(withHostSession(config, sessionId), { onEvent: printEvent, tools: printToolEvents });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  const history = app.store.loadRecentMessages(sessionId, config.store.historyLimit);
  console.error(`[session] ${sessionId} (store=${config.store.kind}, ${history.length} earlier message(s) loaded)`);
  console.error(`[session] resume later with: npm start -- --session ${sessionId}   |   type "exit" to quit`);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    rl.close();
    await app.close();
  };
  process.once("SIGINT", () => void shutdown().then(() => process.exit(130)));

  try {
    // The async iterator buffers lines typed (or piped) while the agent is still
    // working; rl.question() would silently drop them.
    const lines = rl[Symbol.asyncIterator]();
    while (!closing) {
      rl.setPrompt("\nyou> ");
      rl.prompt();
      const next = await lines.next();
      if (next.done) break; // stdin closed (EOF)
      const line = String(next.value).trim();
      if (!line) continue;
      if (line === "exit" || line === "quit") break;
      try {
        const turn = await app.orchestrator.handle(sessionId, line);
        console.log(`\nagent> ${turn.answer}`);
      } catch (e) {
        console.error(`[error] ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } finally {
    await shutdown();
  }
}
