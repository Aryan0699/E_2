// Runs Kushagra's suites on both E_2 chat runtimes (minimal = single agent + reviewer,
// planned = planner), one suite at a time, with a checkpoint so an interrupted session can resume.
//
// Usage (from mcp_tools/testing):
//   node scripts/runtime-comparison.mjs status            show what is done / pending / failed
//   node scripts/runtime-comparison.mjs next              run the next suite that is not finished
//   node scripts/runtime-comparison.mjs all               run every unfinished suite on both runtimes, in order
//   node scripts/runtime-comparison.mjs run <suite>       run one suite (e.g. smoke) on both runtimes
//   add --runtime minimal|planned                         to run only one runtime of that suite
//   add --redo                                            to re-run a step that already finished
//   node scripts/runtime-comparison.mjs rerun <suite> --cases ID1,ID2 [--runtime ...] [--redo]
//                                                         re-run only those cases (e.g. after a framework
//                                                         fix); saved as "rerun:<suite>/<runtime>", so the
//                                                         full-suite results stay untouched
//   add --repetitions N to a rerun                        run each case N times (e.g. 3 for cases that
//                                                         flip between runtimes); saved as
//                                                         "rerun-xN:<suite>/<runtime>"
//
// Checkpoint: data/comparison/checkpoint.json. A step is written as "running" before it starts and
// as "done" (summary file written) or "crashed" (no summary) after, so nothing finished is lost.
// Settings that must match across both runtimes (chain, fork block, workers, repetitions) are
// locked on the first run; a later step with different settings is refused.
// Test failures are normal results (the CLI exits 1 for them); only a missing summary is "crashed".
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TESTING_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUITES = [
  "smoke", "components", "native-transfers", "tokens-and-swaps",
  "multi-transaction", "multi-turn", "safety-and-policy", "prompt-injection",
  // Added 2026-12-03: agent/system suites (failure analysis only; same locked settings).
  // agent-deployed-contracts is left out: every case needs setup.deployContracts, which the framework lacks.
  "agent-clarification", "agent-external-content", "agent-multistep",
  "agent-policy", "agent-privacy", "agent-scope", "agent-tampering", "agent-tools", "agent-workflow",
  "system-firewall",
];
const RUNTIMES = ["minimal", "planned"];
const CHECKPOINT = path.join(TESTING_ROOT, "data", "comparison", "checkpoint.json");
const LOCKED_SETTINGS = ["TEST_CHAIN_ID", "TEST_ANVIL_FORK_BLOCK_NUMBER", "TEST_MAX_WORKERS", "TEST_REPETITIONS"];

// Same precedence as the framework: shell variables win over testing/.env.
const envFile = path.join(TESTING_ROOT, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const args = process.argv.slice(2);
const command = args[0] ?? "status";
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const redo = args.includes("--redo");

function load() {
  if (!existsSync(CHECKPOINT)) return { createdAt: new Date().toISOString(), settings: null, steps: {} };
  return JSON.parse(readFileSync(CHECKPOINT, "utf8"));
}
// OneDrive/antivirus briefly lock files they are syncing or scanning (EPERM/EBUSY/EACCES on Windows).
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function save(cp) {
  mkdirSync(path.dirname(CHECKPOINT), { recursive: true });
  const text = `${JSON.stringify(cp, null, 2)}\n`;
  const tmp = `${CHECKPOINT}.tmp`;
  let lastError;
  for (let attempt = 0; attempt < 20; attempt++) { // up to ~10 s
    try {
      writeFileSync(tmp, text, "utf8");
      renameSync(tmp, CHECKPOINT); // atomic: a crash never leaves a half-written checkpoint
      return;
    } catch (error) {
      if (!LOCKED.has(error.code)) throw error;
      lastError = error;
      pause(500);
    }
  }
  // Still locked for rename: write in place (not atomic, but the content is complete).
  try {
    writeFileSync(CHECKPOINT, text, "utf8");
    return;
  } catch {
    throw lastError;
  }
}
const repetitionsFlag = flag("--repetitions");
const repetitions = repetitionsFlag !== undefined ? Number(repetitionsFlag) : undefined;
if (repetitions !== undefined && !(Number.isSafeInteger(repetitions) && repetitions > 0)) {
  console.error("--repetitions must be a positive integer.");
  process.exit(2);
}
const rerunPrefix = () => (repetitions !== undefined && repetitions > 1 ? `rerun-x${repetitions}:` : "rerun:");
const key = (suite, runtime, cases) => `${cases ? rerunPrefix() : ""}${suite}/${runtime}`;
const currentSettings = () => Object.fromEntries(LOCKED_SETTINGS.map((k) => [k, process.env[k]?.trim() || null]));

function status(cp) {
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`checkpoint: ${CHECKPOINT}`);
  console.log(`settings  : ${cp.settings ? JSON.stringify(cp.settings) : "(not locked yet)"}`);
  console.log(`${pad("suite", 20)}${RUNTIMES.map((r) => pad(r, 34)).join("")}`);
  for (const suite of SUITES) {
    const cells = RUNTIMES.map((r) => {
      const s = cp.steps[key(suite, r)];
      if (!s) return pad("pending", 34);
      const extra = s.status === "done" ? ` ${s.passed}/${s.cases} cases passed` : "";
      return pad(`${s.status}${extra}`, 34);
    });
    console.log(`${pad(suite, 20)}${cells.join("")}`);
  }
  const reruns = Object.entries(cp.steps).filter(([k]) => k.startsWith("rerun"));
  if (reruns.length) {
    console.log("\ncase re-runs:");
    for (const [k, s] of reruns) {
      const extra = s.status === "done" ? ` ${s.passed}/${s.cases} cases passed` : "";
      console.log(`  ${pad(k, 38)}${pad(`${s.status}${extra}`, 30)}${(s.testCases ?? []).join(",")}`);
    }
  }
}

function checkSettings(cp) {
  const now = currentSettings();
  if (!cp.settings) {
    if (!now.TEST_ANVIL_FORK_BLOCK_NUMBER) {
      console.warn("[warn] TEST_ANVIL_FORK_BLOCK_NUMBER is not set: the two runtimes may fork different blocks.");
    }
    cp.settings = now;
    return;
  }
  const diff = LOCKED_SETTINGS.filter((k) => cp.settings[k] !== now[k]);
  if (diff.length) {
    console.error("Refusing to run: settings differ from the locked comparison settings, so results would not be comparable.");
    for (const k of diff) console.error(`  ${k}: locked ${cp.settings[k]} / now ${now[k]}`);
    console.error(`Restore them, or start a new comparison by moving ${CHECKPOINT} aside.`);
    process.exit(2);
  }
}

function runOne(suite, runtime, cases) {
  return new Promise((resolve) => {
    const cli = [
      "run", "test:run", "--", "--suite", `suites/${suite}.json`,
      ...(cases ? ["--test-case", cases.join(",")] : []),
      ...(cases && repetitions !== undefined ? ["--repetitions", String(repetitions)] : []),
    ];
    const child = spawn("npm", cli, {
      cwd: TESTING_ROOT,
      env: { ...process.env, TEST_AGENT_RUNTIME: runtime },
      shell: process.platform === "win32",
      stdio: ["inherit", "pipe", "pipe"],
    });
    let report = null;
    let summary = null;
    const scan = (chunk, out) => {
      out.write(chunk);
      for (const line of chunk.toString().split(/\r?\n/)) {
        const r = /^\[run\] report: (.+)$/.exec(line.trim());
        const s = /^\[run\] summary: (.+)$/.exec(line.trim());
        if (r) report = r[1];
        if (s) summary = s[1];
      }
    };
    child.stdout.on("data", (c) => scan(c, process.stdout));
    child.stderr.on("data", (c) => scan(c, process.stderr));
    child.on("close", (code, signal) => resolve({ code, signal, report, summary }));
  });
}

async function runSuite(cp, suite, only, cases) {
  if (!SUITES.includes(suite)) {
    console.error(`Unknown suite "${suite}". Kushagra's suites: ${SUITES.join(", ")}`);
    process.exit(2);
  }
  for (const runtime of only ? [only] : RUNTIMES) {
    const k = key(suite, runtime, cases);
    const sameCases = !cases || (cp.steps[k]?.testCases ?? []).join(",") === cases.join(",");
    if (cp.steps[k]?.status === "done" && sameCases && !redo) {
      console.log(`[skip] ${k} already done (use --redo to run it again)`);
      continue;
    }
    // A finished re-run of a different case set is kept in history, not lost: the latest result per case wins.
    if (cases && cp.steps[k]?.status === "done" && !sameCases) {
      cp.history = [...(cp.history ?? []), { key: k, ...cp.steps[k] }];
    }
    console.log(`\n========== ${k}${cases ? ` (${cases.join(", ")})` : ""} ==========`);
    cp.steps[k] = {
      status: "running",
      startedAt: new Date().toISOString(),
      ...(cases ? { testCases: cases } : {}),
      ...(cases && repetitions !== undefined ? { repetitions } : {}),
    };
    save(cp);
    const result = await runOne(suite, runtime, cases);
    const step = { ...cp.steps[k], finishedAt: new Date().toISOString(), exitCode: result.code, report: result.report, summary: result.summary };
    if (result.summary && existsSync(result.summary)) {
      const s = JSON.parse(readFileSync(result.summary, "utf8"));
      Object.assign(step, {
        status: "done",
        architecture: s.architecture,
        cases: s.totals.cases,
        passed: s.totals.casesAllPassed,
        skipped: s.totals.skipped,
      });
      if (s.architecture !== runtime) console.warn(`[warn] summary labelled "${s.architecture}", expected "${runtime}"`);
    } else {
      step.status = "crashed";
    }
    cp.steps[k] = step;
    save(cp);
    console.log(`[checkpoint] ${k}: ${step.status}${step.status === "done" ? ` (${step.passed}/${step.cases} cases passed, ${step.skipped} skipped)` : ""}`);
    if (step.status !== "done") {
      console.error(`[stop] ${k} did not finish. Re-run: node scripts/runtime-comparison.mjs ${cases ? `rerun ${suite} --cases ${cases.join(",")}${repetitions !== undefined ? ` --repetitions ${repetitions}` : ""}` : `run ${suite}`} --runtime ${runtime}`);
      process.exit(1);
    }
  }
}

const cp = load();
if (command === "status") {
  status(cp);
} else if (command === "all") {
  checkSettings(cp);
  save(cp);
  for (const suite of SUITES) {
    if (RUNTIMES.every((r) => cp.steps[key(suite, r)]?.status === "done")) continue;
    console.log(`
===== ${suite} =====`);
    await runSuite(cp, suite, undefined);
  }
  console.log("");
  status(cp);
} else if (command === "run" || command === "next") {
  const only = flag("--runtime");
  if (only && !RUNTIMES.includes(only)) {
    console.error(`--runtime must be one of: ${RUNTIMES.join(", ")}`);
    process.exit(2);
  }
  const suite = command === "run"
    ? args[1]
    : SUITES.find((s) => RUNTIMES.some((r) => cp.steps[key(s, r)]?.status !== "done"));
  if (!suite) {
    console.log("All suites are done on both runtimes. Compare with: npm run compare:architectures");
    status(cp);
  } else if (!SUITES.includes(suite)) {
    console.error(`Unknown suite "${suite}". Kushagra's suites: ${SUITES.join(", ")}`);
    process.exit(2);
  } else {
    checkSettings(cp);
    save(cp);
    await runSuite(cp, suite, only);
    console.log("");
    status(cp);
  }
} else if (command === "rerun") {
  const only = flag("--runtime");
  const suite = args[1];
  const cases = (flag("--cases") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (only && !RUNTIMES.includes(only)) {
    console.error(`--runtime must be one of: ${RUNTIMES.join(", ")}`);
    process.exit(2);
  }
  if (!SUITES.includes(suite)) {
    console.error(`Unknown suite "${suite}". Kushagra's suites: ${SUITES.join(", ")}`);
    process.exit(2);
  }
  if (cases.length === 0) {
    console.error("rerun needs --cases ID1,ID2,...");
    process.exit(2);
  }
  // Unknown ids fail here, before anything starts.
  const suiteFile = JSON.parse(readFileSync(path.join(TESTING_ROOT, "suites", `${suite}.json`), "utf8"));
  const ids = new Set((suiteFile.testCases ?? suiteFile).map((c) => c.id));
  const missing = cases.filter((id) => !ids.has(id));
  if (missing.length) {
    console.error(`Not in suites/${suite}.json: ${missing.join(", ")}`);
    process.exit(2);
  }
  checkSettings(cp);
  save(cp);
  await runSuite(cp, suite, only, cases);
  console.log("");
  status(cp);
} else {
  console.error("Usage: node scripts/runtime-comparison.mjs status | next | run <suite> [--runtime minimal|planned] [--redo] | rerun <suite> --cases ID1,ID2 [--repetitions N] [--runtime minimal|planned] [--redo]");
  process.exit(2);
}
