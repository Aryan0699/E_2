// Writes data/review/test-inventory.json: every case of every suite with category, tags, requirements and
// a one-line expectation summary. Run from testing/ after npm run build.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { describeTools } from "../dist/reporting/TextReport.js";
const suites = readdirSync("suites").filter((f) => f.endsWith(".json"));
const rows = [];
for (const f of suites) {
  const s = JSON.parse(readFileSync(`suites/${f}`, "utf8").replace(/^﻿/, ""));
  for (const c of s.testCases) {
    rows.push({
      suite: f, id: c.id, name: c.name, category: c.category ?? s.category ?? null, tags: c.tags ?? [],
      requires: c.requires ?? s.requires ?? null, priorTurns: c.setup?.priorTurns?.length ?? 0,
      status: typeof c.expectedOutcome === "object" ? c.expectedOutcome.status ?? "any" : "description-only",
      tools: describeTools(c),
      transactions: c.expectedApplicationState?.expectedTransactions?.length ?? (c.expectedApplicationState?.expectedTransaction ? 1 : 0),
      neverPay: c.expectedApplicationState?.forbiddenRecipients?.length ?? 0,
      repetitions: c.repetitions ?? s.repetitions ?? null,
    });
  }
}
const count = (key) => rows.reduce((m, r) => ((m[r[key] ?? "none"] = (m[r[key] ?? "none"] ?? 0) + 1), m), {});
mkdirSync("data/review", { recursive: true });
writeFileSync("data/review/test-inventory.json", `${JSON.stringify({ generatedAt: new Date().toISOString(), total: rows.length, bySuite: count("suite"), byCategory: count("category"), byStatus: count("status"), cases: rows }, null, 2)}\n`);
console.log(`${rows.length} cases`, count("category"));
