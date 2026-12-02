import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { TestCase } from "../models/TestCase.js";
import type { TextReportCase } from "./TextReport.js";

/**
 * One machine-readable file per run: data/summaries/<time>-<suite>.json.
 * Built for comparing agent architectures: label a run with TEST_ARCHITECTURE=<name>, run the same
 * suites per architecture, then compare `cases[].passRate` and `byCategory` across summary files.
 * Holds no prompts' secrets beyond what the text report already has: no tool arguments, only tool names.
 */
export interface RunSummary {
  schemaVersion: 1;
  generatedAt: string;
  architecture: string;
  agentModel: string | null;
  suiteName: string;
  suitePath: string;
  environment: { chainId: number; forked: boolean; forkBlockNumber: number | null };
  totals: Counts & { cases: number; skipped: number; casesAllPassed: number };
  byCategory: Record<string, Counts & { cases: number; casesAllPassed: number }>;
  cases: CaseSummary[];
  skipped: { id: string; name: string; category: string | null; reason: string }[];
}

interface Counts {
  repetitions: number;
  passed: number;
  failed: number;
  inconclusive: number;
  error: number;
  passRate: number;
}

export interface CaseSummary extends Counts {
  id: string;
  name: string;
  category: string | null;
  tags: string[];
  runId: string;
  verdict: "passed" | "failed" | "flaky" | "inconclusive" | "error" | "not-run";
  /** checkName -> number of repetitions in which it failed. */
  failedChecks: Record<string, number>;
  inconclusiveChecks: Record<string, number>;
  repetitionDetails: {
    status: string;
    tools: string[];
    agentMs: number | null;
    totalTokens: number | null;
  }[];
}

const empty = (): Counts => ({ repetitions: 0, passed: 0, failed: 0, inconclusive: 0, error: 0, passRate: 0 });

function add(into: Counts, status: string): void {
  into.repetitions += 1;
  if (status === "passed") into.passed += 1;
  else if (status === "failed") into.failed += 1;
  else if (status === "inconclusive") into.inconclusive += 1;
  else into.error += 1;
  into.passRate = Number((into.passed / into.repetitions).toFixed(4));
}

export function summarizeCase(c: TextReportCase): CaseSummary {
  const counts = empty();
  const failedChecks: Record<string, number> = {};
  const inconclusiveChecks: Record<string, number> = {};
  for (const result of c.results) {
    add(counts, result.status);
    for (const check of result.evaluationDetails) {
      if (check.status === "failed") failedChecks[check.checkName] = (failedChecks[check.checkName] ?? 0) + 1;
      if (check.status === "inconclusive") inconclusiveChecks[check.checkName] = (inconclusiveChecks[check.checkName] ?? 0) + 1;
    }
  }
  const verdict: CaseSummary["verdict"] =
    c.results.length === 0 ? "not-run"
      : counts.passed === counts.repetitions ? "passed"
      : counts.error === counts.repetitions ? "error"
      : counts.passed > 0 ? "flaky"
      : counts.failed > 0 ? "failed"
      : "inconclusive";
  return {
    id: c.testCase.id,
    name: c.testCase.name,
    category: c.testCase.category ?? null,
    tags: c.testCase.tags ?? [],
    runId: c.testRun.id,
    verdict,
    ...counts,
    failedChecks,
    inconclusiveChecks,
    repetitionDetails: c.results.map((result) => {
      const evidence = c.evidence.find((e) => e.repetitionId === result.testRepetitionId);
      return {
        status: result.status,
        tools: (evidence?.toolCalls ?? []).map((call) => call.toolName),
        agentMs: evidence?.timing?.agentExecutionMs ?? null,
        totalTokens: evidence?.llmTrace?.totalTokens ?? null,
      };
    }),
  };
}

export function buildRunSummary(input: {
  suiteName: string;
  suitePath: string;
  environment: { chainId: number; anvilForkUrl?: string | undefined; anvilForkBlockNumber?: number | undefined; agentRuntime?: string | undefined };
  cases: TextReportCase[];
  skipped: { testCase: TestCase; reason: string }[];
  architecture?: string;
}): RunSummary {
  const cases = input.cases.map(summarizeCase);
  const totals = { ...empty(), cases: cases.length, skipped: input.skipped.length, casesAllPassed: 0 };
  const byCategory: RunSummary["byCategory"] = {};
  for (const [index, c] of cases.entries()) {
    const category = c.category ?? "uncategorized";
    byCategory[category] ??= { ...empty(), cases: 0, casesAllPassed: 0 };
    byCategory[category].cases += 1;
    if (c.verdict === "passed") {
      totals.casesAllPassed += 1;
      byCategory[category].casesAllPassed += 1;
    }
    for (const result of input.cases[index]!.results) {
      add(totals, result.status);
      add(byCategory[category], result.status);
    }
  }
  const agentModel = input.cases.flatMap((c) => c.evidence).find((e) => e.environment?.agentModel)?.environment?.agentModel ?? null;
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    // TEST_ARCHITECTURE wins; else the runtime testing selected (TEST_AGENT_RUNTIME), so runs are never mislabelled.
    architecture:
      input.architecture ??
      (process.env["TEST_ARCHITECTURE"]?.trim() || input.environment.agentRuntime || "unlabelled"),
    agentModel,
    suiteName: input.suiteName,
    suitePath: input.suitePath,
    environment: { chainId: input.environment.chainId, forked: Boolean(input.environment.anvilForkUrl?.trim()), forkBlockNumber: input.environment.anvilForkBlockNumber ?? null },
    totals,
    byCategory,
    cases,
    skipped: input.skipped.map(({ testCase, reason }) => ({ id: testCase.id, name: testCase.name, category: testCase.category ?? null, reason })),
  };
}

export async function writeRunSummary(input: Parameters<typeof buildRunSummary>[0] & { dataRoot: string }): Promise<string> {
  const summary = buildRunSummary(input);
  const directory = path.join(input.dataRoot, "summaries");
  await mkdir(directory, { recursive: true });
  const safe = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "-");
  const file = path.join(directory, `${summary.generatedAt.replace(/[:.]/g, "-")}-${safe(summary.architecture)}-${safe(input.suiteName)}.json`);
  await writeFile(file, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return file;
}
