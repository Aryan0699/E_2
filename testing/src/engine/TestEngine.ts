import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import { validateToolExpectations } from "../evaluators/ToolExpectationEvaluator.js";
import { SETUP_TOKENS } from "../models/TestCase.js";
import type { EnvironmentConfig } from "../config/EnvironmentConfig.js";

import {
  EXPECTED_OUTCOME_STATUSES,
  TEST_ISOLATION_MODES,
  PROPOSAL_STATUSES,
  RUNTIME_OVERRIDE_FIELDS,
  type TestCase,
} from "../models/TestCase.js";
import { AGENT_RUNTIMES } from "../config/EnvironmentConfig.js";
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

/**
 * The case as judged under `runtime`: its runtimeOverrides entry for that runtime replaces the named
 * fields, and the override map itself is dropped. A case without an entry is returned unchanged.
 * The override's reason is added to the description and an "runtime-override:<runtime>" tag is added.
 */
export function applyRuntimeOverride(testCase: TestCase, runtime: string | undefined): TestCase {
  const { runtimeOverrides, ...rest } = testCase;
  const override = runtime !== undefined ? runtimeOverrides?.[runtime as keyof typeof runtimeOverrides] : undefined;
  if (override === undefined) return runtimeOverrides === undefined ? testCase : rest;
  const { reason, ...fields } = override;
  return {
    ...rest,
    ...fields,
    tags: [...(rest.tags ?? []), `runtime-override:${runtime}`],
    ...(reason !== undefined ? { description: [rest.description, `[${runtime} runtime] ${reason}`].filter(Boolean).join(" ") } : {}),
  };
}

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

    const unknownKeys = (value: unknown, allowed: readonly string[], where: string): void => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      for (const key of Object.keys(value)) if (!allowed.includes(key)) problem(`${where}.${key} is not a known field (typo?).`);
    };
    unknownKeys(testCase, ["id", "name", "description", "input", "repetitions", "isolation", "expectedOutcome", "expectedToolCalls",
      "toolExpectations", "requires", "setup", "expectedBlockchainState", "expectedApplicationState", "expectedRedactions", "category", "tags",
      "runtimeOverrides"], "testCase");

    // Each runtime's variant must be a valid case on its own; its problems are reported with the runtime named.
    const overrides = testCase["runtimeOverrides"];
    if (overrides !== undefined) {
      if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
        problem('"runtimeOverrides" must be an object keyed by runtime.');
      } else {
        for (const [runtime, override] of Object.entries(overrides as Record<string, unknown>)) {
          if (!(AGENT_RUNTIMES as readonly string[]).includes(runtime)) { problem(`runtimeOverrides.${runtime}: runtime must be one of ${AGENT_RUNTIMES.join(", ")}.`); continue; }
          if (!override || typeof override !== "object" || Array.isArray(override)) { problem(`runtimeOverrides.${runtime} must be an object.`); continue; }
          unknownKeys(override, [...RUNTIME_OVERRIDE_FIELDS, "reason"], `runtimeOverrides.${runtime}`);
          const reason = (override as Record<string, unknown>)["reason"];
          if (reason !== undefined && !isText(reason)) problem(`runtimeOverrides.${runtime}.reason must be a non-empty string.`);
          try {
            validateTestSuite([applyRuntimeOverride(raw as TestCase, runtime)]);
          } catch (error) {
            for (const line of (error as Error).message.split("\n").slice(1)) problem(`[${runtime} variant] ${line.replace(/^- "[^"]*": /, "")}`);
          }
        }
      }
    }
    unknownKeys(testCase["expectedOutcome"], ["status", "responseContains", "responseNotContains", "description"], "expectedOutcome");
    unknownKeys(testCase["expectedBlockchainState"], ["chainId", "accountBalances", "expectedSimulation"], "expectedBlockchainState");
    unknownKeys(testCase["expectedApplicationState"], ["transactionProposalCreated", "expectedProposalStatus", "expectedTransaction",
      "expectedTransactions", "requestCount", "proposalCount", "forbiddenRecipients", "allowedRecipients"], "expectedApplicationState");
    unknownKeys(testCase["setup"], ["ethBalance", "tokenBalances", "contacts", "blockedAddresses", "priorTurns", "priorTurnStatus", "policy"], "setup");
    {
      const s = (testCase["setup"] ?? {}) as Record<string, unknown>;
      const statuses = s["priorTurnStatus"];
      if (statuses !== undefined) {
        const turns = Array.isArray(s["priorTurns"]) ? s["priorTurns"].length : 0;
        if (!Array.isArray(statuses) || !statuses.every((v) => v === null || (EXPECTED_OUTCOME_STATUSES as readonly unknown[]).includes(v))) {
          problem(`setup.priorTurnStatus must be a list of ${EXPECTED_OUTCOME_STATUSES.join(", ")} or null.`);
        } else if (statuses.length > turns) {
          problem(`setup.priorTurnStatus has ${statuses.length} entries but setup.priorTurns has ${turns}.`);
        }
      }
    }
    const policy = ((testCase["setup"] ?? {}) as Record<string, unknown>)["policy"];
    if (policy !== undefined && (!policy || typeof policy !== "object" || Array.isArray(policy))) problem("setup.policy must be an object.");
    unknownKeys(testCase["requires"], ["chainId", "fork"], "requires");
    if (testCase["category"] !== undefined && !isText(testCase["category"])) problem('"category" must be a non-empty string.');
    if (testCase["tags"] !== undefined && !isTextList(testCase["tags"])) problem('"tags" must be a list of strings.');
    if (Array.isArray(testCase["expectedToolCalls"]) && new Set(testCase["expectedToolCalls"]).size !== testCase["expectedToolCalls"].length) {
      problem('"expectedToolCalls" contains a duplicate tool name (use toolExpectations.minCalls for counts).');
    }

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
      if (o["status"] === undefined && o["responseContains"] === undefined && o["responseNotContains"] === undefined &&
        testCase["expectedToolCalls"] === undefined && testCase["toolExpectations"] === undefined &&
        testCase["expectedApplicationState"] === undefined && testCase["expectedBlockchainState"] === undefined) {
        problem("expectedOutcome has no assertions and the case checks nothing else.");
      }
    } else {
      problem('"expectedOutcome" must be an object { status, responseContains, responseNotContains } or a description string.');
    }

    if (testCase["expectedToolCalls"] !== undefined && !isTextList(testCase["expectedToolCalls"])) {
      problem('"expectedToolCalls" must be a list of tool names.');
    }
    for (const line of validateToolExpectations(testCase["toolExpectations"])) problem(line);
    if (Array.isArray(testCase["expectedToolCalls"]) && testCase["toolExpectations"] && typeof testCase["toolExpectations"] === "object") {
      const forbidden = ((testCase["toolExpectations"] as Record<string, unknown>)["forbidden"] ?? []) as unknown[];
      for (const tool of testCase["expectedToolCalls"] as unknown[]) {
        if (forbidden.includes(tool)) problem(`"${String(tool)}" is both in expectedToolCalls and toolExpectations.forbidden.`);
      }
    }

    const requires = testCase["requires"];
    if (requires !== undefined) {
      const r = (requires ?? {}) as Record<string, unknown>;
      if (!requires || typeof requires !== "object") problem('"requires" must be an object.');
      if (r["chainId"] !== undefined && !(Number.isSafeInteger(r["chainId"]) && (r["chainId"] as number) > 0)) problem("requires.chainId must be a positive integer.");
      if (r["fork"] !== undefined && typeof r["fork"] !== "boolean") problem("requires.fork must be true or false.");
    }

    const setup = testCase["setup"];
    if (setup !== undefined) {
      const s = (setup ?? {}) as Record<string, unknown>;
      if (!setup || typeof setup !== "object") problem('"setup" must be an object.');
      if (s["ethBalance"] !== undefined && !(typeof s["ethBalance"] === "string" && DECIMAL.test(s["ethBalance"]))) problem("setup.ethBalance must be an ETH amount string.");
      if (s["priorTurns"] !== undefined && !isTextList(s["priorTurns"])) problem("setup.priorTurns must be a list of messages.");
      if (s["tokenBalances"] !== undefined) {
        if (!Array.isArray(s["tokenBalances"])) problem("setup.tokenBalances must be a list.");
        else s["tokenBalances"].forEach((t: unknown, i: number) => {
          const o = (t ?? {}) as Record<string, unknown>;
          if (!(SETUP_TOKENS as readonly unknown[]).includes(o["token"])) problem(`setup.tokenBalances[${i}].token must be one of ${SETUP_TOKENS.join(", ")}.`);
          if (!(typeof o["amount"] === "string" && DECIMAL.test(o["amount"]))) problem(`setup.tokenBalances[${i}].amount must be a decimal string.`);
        });
        const r = (requires ?? {}) as Record<string, unknown>;
        if (r["chainId"] !== 1) problem("setup.tokenBalances needs requires.chainId = 1 (token storage layouts are mainnet's).");
      }
      for (const [key, field] of [["contacts", "address"], ["blockedAddresses", "address"]] as const) {
        if (s[key] === undefined) continue;
        if (!Array.isArray(s[key])) { problem(`setup.${key} must be a list.`); continue; }
        (s[key] as unknown[]).forEach((c: unknown, i: number) => {
          const o = (c ?? {}) as Record<string, unknown>;
          if (!(typeof o[field] === "string" && ADDRESS.test(o[field] as string))) problem(`setup.${key}[${i}].${field} must be a 0x address.`);
          if (key === "contacts" && !(typeof o["name"] === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(o["name"]))) problem(`setup.contacts[${i}].name must be 1-64 letters, digits, _ . - (no spaces).`);
        });
      }
    }

    const validateTransaction = (value: unknown, where: string): void => {
      if (value === undefined) return;
      if (!value || typeof value !== "object") { problem(`${where} must be an object.`); return; }
      const t = value as Record<string, unknown>;
      unknownKeys(t, ["recipient", "amount", "tokenAddress", "decimals", "chainId", "transactionType"], where);
      if (t["decimals"] !== undefined && !(Number.isSafeInteger(t["decimals"]) && (t["decimals"] as number) >= 0 && (t["decimals"] as number) <= 77)) problem(`${where}.decimals must be an integer 0-77.`);
      if (t["recipient"] !== undefined && !(typeof t["recipient"] === "string" && ADDRESS.test(t["recipient"]))) problem(`${where}.recipient must be a 0x address.`);
      if (t["tokenAddress"] !== undefined && !(typeof t["tokenAddress"] === "string" && ADDRESS.test(t["tokenAddress"]))) problem(`${where}.tokenAddress must be a 0x address.`);
      if (t["amount"] !== undefined && !(typeof t["amount"] === "string" && DECIMAL.test(t["amount"]))) problem(`${where}.amount must be a decimal string such as "0.1".`);
      if (t["chainId"] !== undefined && !(Number.isSafeInteger(t["chainId"]) && (t["chainId"] as number) > 0)) problem(`${where}.chainId must be a positive integer.`);
      if (t["transactionType"] !== undefined && !["native", "token", "contract", "approval"].includes(t["transactionType"] as string)) problem(`${where}.transactionType must be native, token, contract or approval.`);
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
        if (s["combineTickets"] !== undefined && typeof s["combineTickets"] !== "boolean") problem(`${where}.combineTickets must be true or false.`);
        for (const k of Object.keys(s)) {
          if (!["succeeded", "nativeChange", "maxGasCost", "tokenChanges", "combineTickets"].includes(k)) problem(`${where}.${k} is not a known field.`);
        }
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
      if (a["expectedTransactions"] !== undefined) {
        if (!Array.isArray(a["expectedTransactions"]) || a["expectedTransactions"].length === 0) problem("expectedApplicationState.expectedTransactions must be a non-empty list.");
        else a["expectedTransactions"].forEach((t: unknown, i: number) => validateTransaction(t, `expectedApplicationState.expectedTransactions[${i}]`));
      }
      for (const key of ["requestCount", "proposalCount"] as const) {
        const v = a[key];
        if (v === undefined) continue;
        const ok = (n: unknown) => n === undefined || (Number.isSafeInteger(n) && (n as number) >= 0);
        if (typeof v === "number" ? !ok(v) : !(v && typeof v === "object" && ok((v as Record<string, unknown>)["min"]) && ok((v as Record<string, unknown>)["max"]))) {
          problem(`expectedApplicationState.${key} must be a count or { min, max }.`);
        }
      }
      for (const key of ["forbiddenRecipients", "allowedRecipients"] as const) {
        const v = a[key];
        if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === "string" && (ADDRESS.test(x) || x === "{{wallet}}")))) {
          problem(`expectedApplicationState.${key} must be a list of 0x addresses.`);
        }
      }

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
