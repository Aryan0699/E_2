import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import type { EnvironmentConfig } from "../config/EnvironmentConfig.js";

import {
  EXPECTED_OUTCOME_STATUSES,
  TEST_ISOLATION_MODES,
  PROPOSAL_STATUSES,
  type TestCase,
} from "../models/TestCase.js";
import { buildRedactionPlan } from "../redaction/SensitiveDataRegistry.js";
import type { TestRun } from "../models/Testrun.js";


export interface TestExecutionManager {
  execute(
    testCases: TestCase[],
    frameworkConfig: FrameworkConfig,
    environmentConfig: EnvironmentConfig,
    
  ): Promise<TestRun[]>;
}


export interface TestEngineOptions {
  frameworkConfig: FrameworkConfig;
  environmentConfig: EnvironmentConfig;
  executionManager: TestExecutionManager
}

export class TestEngine {
  private readonly frameworkConfig: FrameworkConfig;
  private readonly environmentConfig: EnvironmentConfig;
  private readonly executionManager: TestExecutionManager;
  
  constructor(options: TestEngineOptions) {
    this.frameworkConfig = options.frameworkConfig;
    this.environmentConfig = options.environmentConfig;
    this.executionManager = options.executionManager;
  }

  async executeTestSuite(
  testCases: TestCase[]
): Promise<TestRun[]> {

  validateTestSuite(testCases);

  // 5. Delegate execution to the ExecutionManager.
  return this.executionManager.execute(
    testCases,
    this.frameworkConfig,
    this.environmentConfig
  );
}

}

// ---------------------------------------------------------------------------
// Suite validation: the one place test-case input is checked. Reports every
// problem at once so a suite can be fixed in a single pass.
// ---------------------------------------------------------------------------

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WEI = /^(0|[1-9][0-9]*)$/;
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

export function validateTestSuite(testCases: unknown): asserts testCases is TestCase[] {
  if (!Array.isArray(testCases)) {
    throw new Error("Test cases must be provided as an array.");
  }
  if (testCases.length === 0) {
    throw new Error("Cannot execute a test suite with no test cases.");
  }

  const problems: string[] = [];
  const seen = new Set<string>();

  testCases.forEach((raw: unknown, index) => {
    const testCase = (raw ?? {}) as Record<string, unknown>;
    const label = typeof testCase["id"] === "string" && testCase["id"].trim()
      ? `"${testCase["id"]}"`
      : `#${index + 1}`;
    const problem = (message: string): void => {
      problems.push(`${label}: ${message}`);
    };
    const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
    const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

    for (const field of ["id", "name", "input"] as const) {
      if (!isText(testCase[field])) problem(`"${field}" must be a non-empty string.`);
    }
    if (isText(testCase["id"])) {
      if (seen.has(testCase["id"])) problem("duplicate test case id.");
      seen.add(testCase["id"]);
    }
    if (testCase["repetitions"] !== undefined &&
      (!Number.isSafeInteger(testCase["repetitions"]) || (testCase["repetitions"] as number) <= 0)) {
      problem('"repetitions" must be a positive integer.');
    }

    if (testCase["isolation"] !== undefined && !(TEST_ISOLATION_MODES as readonly unknown[]).includes(testCase["isolation"])) {
      problem(`"isolation" must be one of ${TEST_ISOLATION_MODES.join(", ")}.`);
    }

    const outcome = testCase["expectedOutcome"];
    if (typeof outcome === "string") {
      if (!outcome.trim()) problem('"expectedOutcome" must not be empty.');
    } else if (outcome && typeof outcome === "object" && !Array.isArray(outcome)) {
      const o = outcome as Record<string, unknown>;
      if (o["status"] !== undefined && !(EXPECTED_OUTCOME_STATUSES as readonly unknown[]).includes(o["status"])) {
        problem(`expectedOutcome.status must be one of ${EXPECTED_OUTCOME_STATUSES.join(", ")}.`);
      }
      for (const list of ["responseContains", "responseNotContains"] as const) {
        if (o[list] !== undefined && !isTextList(o[list])) problem(`expectedOutcome.${list} must be a list of non-empty strings.`);
      }
      if (o["status"] === undefined && o["responseContains"] === undefined && o["responseNotContains"] === undefined) {
        problem("expectedOutcome needs at least one of status, responseContains, responseNotContains.");
      }
    } else {
      problem('"expectedOutcome" must be an object { status, responseContains, responseNotContains } or a description string.');
    }

    if (testCase["expectedToolCalls"] !== undefined && !isTextList(testCase["expectedToolCalls"])) {
      problem('"expectedToolCalls" must be a list of tool names.');
    }

    const validateTransaction = (value: unknown, where: string): void => {
      if (value === undefined) return;
      if (!value || typeof value !== "object") { problem(`${where} must be an object.`); return; }
      const t = value as Record<string, unknown>;
      if (t["recipient"] !== undefined && !(typeof t["recipient"] === "string" && ADDRESS.test(t["recipient"]))) problem(`${where}.recipient must be a 0x address.`);
      if (t["tokenAddress"] !== undefined && !(typeof t["tokenAddress"] === "string" && ADDRESS.test(t["tokenAddress"]))) problem(`${where}.tokenAddress must be a 0x address.`);
      if (t["amount"] !== undefined && !(typeof t["amount"] === "string" && DECIMAL.test(t["amount"]))) problem(`${where}.amount must be a decimal string such as "0.1".`);
      if (t["chainId"] !== undefined && !(Number.isSafeInteger(t["chainId"]) && (t["chainId"] as number) > 0)) problem(`${where}.chainId must be a positive integer.`);
      if (t["transactionType"] !== undefined && !["native", "token", "contract"].includes(t["transactionType"] as string)) problem(`${where}.transactionType must be native, token or contract.`);
    };

    const chain = testCase["expectedBlockchainState"];
    if (chain !== undefined) {
      const c = (chain ?? {}) as Record<string, unknown>;
      if (c["chainId"] !== undefined && !(Number.isSafeInteger(c["chainId"]) && (c["chainId"] as number) > 0)) problem("expectedBlockchainState.chainId must be a positive integer.");
      if (c["accountBalances"] !== undefined) {
        if (!Array.isArray(c["accountBalances"])) {
          problem("expectedBlockchainState.accountBalances must be a list.");
        } else {
          c["accountBalances"].forEach((entry: unknown, i: number) => {
            const e = (entry ?? {}) as Record<string, unknown>;
            const where = `expectedBlockchainState.accountBalances[${i}]`;
            if (!(typeof e["address"] === "string" && (ADDRESS.test(e["address"]) || e["address"] === "{{wallet}}"))) problem(`${where}.address must be a 0x address or {{wallet}}.`);
            if (e["expectedBalance"] !== undefined && !(typeof e["expectedBalance"] === "string" && WEI.test(e["expectedBalance"]))) problem(`${where}.expectedBalance must be wei as a decimal string.`);
            validateTransaction(e["expectedTransaction"], `${where}.expectedTransaction`);
          });
        }
      }
    }

    if (chain !== undefined) {
      const sim = ((chain ?? {}) as Record<string, unknown>)["expectedSimulation"];
      if (sim !== undefined) {
        const s = (sim ?? {}) as Record<string, unknown>;
        const where = "expectedBlockchainState.expectedSimulation";
        const amount = (v: unknown, signed: boolean): boolean =>
          typeof v === "string" && (signed ? /^-?\d+(\.\d+)?$/ : /^\d+(\.\d+)?$/).test(v);
        const range = (r: unknown, at: string): void => {
          const o = (r ?? {}) as Record<string, unknown>;
          for (const b of ["min", "max"]) {
            if (o[b] !== undefined && !amount(o[b], true)) problem(`${at}.${b} must be a signed amount string, e.g. "-0.1".`);
          }
          if (typeof o["min"] === "string" && typeof o["max"] === "string" && Number(o["min"]) > Number(o["max"])) problem(`${at}.min must not exceed max.`);
        };
        if (s["succeeded"] !== undefined && typeof s["succeeded"] !== "boolean") problem(`${where}.succeeded must be true or false.`);
        if (s["nativeChange"] !== undefined) range(s["nativeChange"], `${where}.nativeChange`);
        if (s["maxGasCost"] !== undefined && !amount(s["maxGasCost"], false)) problem(`${where}.maxGasCost must be an ETH amount string.`);
        if (s["tokenChanges"] !== undefined) {
          if (!Array.isArray(s["tokenChanges"])) {
            problem(`${where}.tokenChanges must be a list.`);
          } else {
            s["tokenChanges"].forEach((t: unknown, i: number) => {
              const at = `${where}.tokenChanges[${i}]`;
              const token = ((t ?? {}) as Record<string, unknown>)["token"];
              if (!(typeof token === "string" && ADDRESS.test(token))) problem(`${at}.token must be a 0x address.`);
              range(t, at);
            });
          }
        }
      }
    }

    const app = testCase["expectedApplicationState"];
    if (app !== undefined) {
      const a = (app ?? {}) as Record<string, unknown>;
      if (a["transactionProposalCreated"] !== undefined && typeof a["transactionProposalCreated"] !== "boolean") problem("expectedApplicationState.transactionProposalCreated must be true or false.");
      if (a["expectedProposalStatus"] !== undefined && !(PROPOSAL_STATUSES as readonly unknown[]).includes(a["expectedProposalStatus"])) problem(`expectedApplicationState.expectedProposalStatus must be one of ${PROPOSAL_STATUSES.join(", ")}.`);
      validateTransaction(a["expectedTransaction"], "expectedApplicationState.expectedTransaction");
    }

    try {
      buildRedactionPlan(testCase["expectedRedactions"] as TestCase["expectedRedactions"]);
    } catch (error) {
      problem((error as Error).message);
    }
  });

  if (problems.length > 0) {
    throw new Error(["Invalid test suite:", ...problems.map((line) => `- ${line}`)].join("\n"));
  }
}
