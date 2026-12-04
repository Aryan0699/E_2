import { readFile } from "node:fs/promises";
import type { TestCase } from "../models/TestCase.js";
import { validateTestSuite } from "../engine/TestEngine.js";
import type { CLICommandHandler, CLIOptions } from "./CLI.js";

export interface RunRequest {
  suitePath: string;
  testCaseId?: string;
  /** Repetitions for every case of this run; overrides case, suite and TEST_REPETITIONS values. */
  repetitions?: number;
}

export interface TestRunExecutor {
  execute(request: RunRequest): Promise<void>;
}

export class RunCommand implements CLICommandHandler {
  constructor(
    private readonly testRunExecutor: TestRunExecutor
  ) {}

  async execute(options: CLIOptions): Promise<void> {
    if (!options.suitePath?.trim()) {
      throw new Error("A test suite file is required: --run --suite <file.json>");
    }

    if (
      options.testCaseId !== undefined &&
      options.testCaseId.trim().length === 0
    ) {
      throw new Error("Test case ID cannot be empty.");
    }

    await this.testRunExecutor.execute({
      suitePath: options.suitePath,
      ...(options.testCaseId !== undefined ? { testCaseId: options.testCaseId } : {}),
      ...(options.repetitions !== undefined ? { repetitions: options.repetitions } : {}),
    });
  }
}

// ---------------------------------------------------------------------------
// Suite file loading. Accepts { suiteName?, repetitions?, testCases: [...] } or a
// bare array. Suite repetitions apply to cases that do not set their own.
// Full field validation happens in TestEngine and ExecutionContextFactory.
// ---------------------------------------------------------------------------


export interface LoadedTestSuite {
  suiteName: string;
  testCases: TestCase[];
}

export async function loadTestSuite(
  suitePath: string,
  testCaseId?: string,
): Promise<LoadedTestSuite> {
  let parsed: unknown;
  try {
    // Strip a UTF-8 byte-order mark (Windows PowerShell 5.1 and some editors add one).
    parsed = JSON.parse((await readFile(suitePath, "utf8")).replace(/^﻿/, ""));
  } catch (error) {
    throw new Error(`Cannot read test suite "${suitePath}": ${(error as Error).message}`);
  }

  const suite = Array.isArray(parsed) ? { testCases: parsed } : (parsed as Record<string, unknown>);
  if (!suite || !Array.isArray(suite["testCases"])) {
    throw new Error(`Test suite "${suitePath}" must contain a "testCases" array.`);
  }

  const suiteRepetitions = suite["repetitions"];
  if (
    suiteRepetitions !== undefined &&
    (!Number.isSafeInteger(suiteRepetitions) || (suiteRepetitions as number) <= 0)
  ) {
    throw new Error("Suite repetitions must be a positive integer.");
  }

  const suiteIsolation = suite["isolation"];
  if (suiteIsolation !== undefined && suiteIsolation !== "session" && suiteIsolation !== "full") {
    throw new Error('Suite isolation must be "session" or "full".');
  }

  let testCases = (suite["testCases"] as TestCase[]).map((testCase) => {
    let resolved = testCase;
    if (resolved?.repetitions === undefined && suiteRepetitions !== undefined) {
      resolved = { ...resolved, repetitions: suiteRepetitions as number };
    }
    for (const key of ["requires", "category"] as const) {
      if (resolved?.[key] === undefined && suite[key] !== undefined) resolved = { ...resolved, [key]: suite[key] } as TestCase;
    }
    if (resolved?.isolation === undefined && suiteIsolation !== undefined) {
      resolved = { ...resolved, isolation: suiteIsolation };
    }
    return resolved;
  });

  validateTestSuite(testCases);

  if (testCaseId !== undefined) {
    // One id, or a comma-separated list: "LGT-007,LGT-010". Suite order is kept.
    const ids = testCaseId.split(",").map((id) => id.trim()).filter((id) => id.length > 0);
    const missing = ids.filter((id) => !testCases.some((testCase) => testCase.id === id));
    if (missing.length > 0) {
      throw new Error(`Test case(s) ${missing.map((id) => `"${id}"`).join(", ")} not in suite "${suitePath}".`);
    }
    testCases = testCases.filter((testCase) => ids.includes(testCase.id));
  }

  return {
    suiteName: typeof suite["suiteName"] === "string" ? suite["suiteName"] : "suite",
    testCases,
  };
}
