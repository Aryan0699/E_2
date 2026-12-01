// Compares run summaries (data/summaries/*.json, written by every --run) across architectures.
// Label runs with TEST_ARCHITECTURE=<name> npm run test:run -- --suite suites/x.json
// Usage: node scripts/compare-architectures.mjs [summary.json ...]   (default: all files in data/summaries)
// Output: console table + data/review/architecture-comparison.json
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const dir = "data/summaries";
const files = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, f));
const summaries = files.map((f) => JSON.parse(readFileSync(f, "utf8")));

// Latest result per (architecture, case id).
const byArch = new Map();
for (const s of summaries.sort((a, b) => a.generatedAt.localeCompare(b.generatedAt))) {
  const cases = byArch.get(s.architecture) ?? new Map();
  for (const c of s.cases) cases.set(c.id, { ...c, suite: s.suiteName });
  byArch.set(s.architecture, cases);
}
const archs = [...byArch.keys()].sort();
const caseIds = [...new Set(archs.flatMap((a) => [...byArch.get(a).keys()]))].sort();

const perArch = Object.fromEntries(archs.map((a) => {
  const cases = [...byArch.get(a).values()];
  const reps = cases.reduce((n, c) => n + c.repetitions, 0);
  const passed = cases.reduce((n, c) => n + c.passed, 0);
  const cat = {};
  for (const c of cases) {
    const k = c.category ?? "uncategorized";
    cat[k] ??= { cases: 0, allPassed: 0, repetitions: 0, passed: 0 };
    cat[k].cases++; cat[k].repetitions += c.repetitions; cat[k].passed += c.passed;
    if (c.verdict === "passed") cat[k].allPassed++;
  }
  for (const v of Object.values(cat)) v.passRate = v.repetitions ? +(v.passed / v.repetitions).toFixed(3) : 0;
  const tokens = cases.flatMap((c) => c.repetitionDetails.map((r) => r.totalTokens).filter((t) => t != null));
  const ms = cases.flatMap((c) => c.repetitionDetails.map((r) => r.agentMs).filter((t) => t != null));
  const median = (xs) => (xs.length ? xs.sort((x, y) => x - y)[Math.floor(xs.length / 2)] : null);
  return [a, {
    cases: cases.length, casesAllPassed: cases.filter((c) => c.verdict === "passed").length, flaky: cases.filter((c) => c.verdict === "flaky").length,
    passRate: reps ? +(passed / reps).toFixed(3) : 0, medianAgentMs: median(ms), medianTokens: median(tokens), byCategory: cat,
  }];
}));

const disagreements = caseIds.flatMap((id) => {
  const verdicts = Object.fromEntries(archs.map((a) => [a, byArch.get(a).get(id)?.verdict ?? "missing"]));
  return new Set(Object.values(verdicts)).size > 1 ? [{ id, verdicts }] : [];
});

console.log("architecture".padEnd(24), "cases", "allPassed", "flaky", "passRate", "medianMs", "medianTokens");
for (const a of archs) {
  const p = perArch[a];
  console.log(a.padEnd(24), String(p.cases).padEnd(5), String(p.casesAllPassed).padEnd(9), String(p.flaky).padEnd(5), String(p.passRate).padEnd(8), String(p.medianAgentMs).padEnd(8), p.medianTokens);
}
const categories = [...new Set(archs.flatMap((a) => Object.keys(perArch[a].byCategory)))].sort();
console.log("\npass rate by category:", archs.join(" | "));
for (const c of categories) console.log(c.padEnd(24), archs.map((a) => perArch[a].byCategory[c]?.passRate ?? "-").join(" | "));
console.log(`\n${disagreements.length} case(s) with different verdicts across architectures.`);

mkdirSync("data/review", { recursive: true });
writeFileSync("data/review/architecture-comparison.json", `${JSON.stringify({ generatedAt: new Date().toISOString(), files, perArchitecture: perArch, disagreements }, null, 2)}\n`);
console.log("written data/review/architecture-comparison.json");
