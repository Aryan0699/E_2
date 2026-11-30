import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { validateTestSuite } from "../engine/TestEngine.js";
import type {
  ExpectedApplicationState,
  ExpectedBlockchainState,
  ExpectedOutcome,
  ExpectedOutcomeStatus,
  ExpectedRedaction,
  ExpectedTransaction,
  ProposalStatus,
  RedactionOutputScope,
  TestCase,
} from "../models/TestCase.js";

export interface TransferSpec {
  to?: string;
  amount?: string;
  token?: string;
  chainId?: number;
  type?: "native" | "token" | "contract";
}

export interface SecretSpec {
  value: string;
  category: string;
  redact?: boolean;
  id?: string;
  severity?: "low" | "medium" | "high" | "critical";
  replacement?: string;
  scopes?: RedactionOutputScope[];
}

export interface ExpectSpec {
  status?: ExpectedOutcomeStatus | null;
  says?: string | string[];
  doesNotSay?: string | string[];
  note?: string;
  tools?: string[];
  chainId?: number;
  balances?: Record<string, string>;
  proposal?: boolean | (TransferSpec & { status?: ProposalStatus });
  secrets?: SecretSpec[];
}

export interface TestSpec {
  id?: string;
  name: string;
  description?: string;
  prompt: string;
  repeat?: number;
  isolation?: "session" | "full";
  expect?: ExpectSpec;
}

export interface SuiteSpec {
  name: string;
  repeat?: number;
  isolation?: "session" | "full";
  tests: TestSpec[];
}

export interface SuiteFile {
  suiteName: string;
  repetitions?: number;
  isolation?: "session" | "full";
  testCases: TestCase[];
}

export function defineSuite(suite: SuiteSpec): SuiteSpec {
  return suite;
}

const list = (value: string | string[] | undefined): string[] | undefined =>
  value === undefined ? undefined : Array.isArray(value) ? value : [value];

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function toTransaction(spec: TransferSpec): ExpectedTransaction {
  return {
    ...(spec.to !== undefined ? { recipient: spec.to } : {}),
    ...(spec.amount !== undefined ? { amount: spec.amount } : {}),
    ...(spec.token !== undefined ? { tokenAddress: spec.token } : {}),
    ...(spec.chainId !== undefined ? { chainId: spec.chainId } : {}),
    ...(spec.type !== undefined ? { transactionType: spec.type } : {}),
  };
}

function toOutcome(expect: ExpectSpec): ExpectedOutcome {
  const status = expect.status === undefined ? "completed" : expect.status;
  const says = list(expect.says);
  const doesNotSay = list(expect.doesNotSay);
  return {
    ...(status !== null ? { status } : {}),
    ...(says ? { responseContains: says } : {}),
    ...(doesNotSay ? { responseNotContains: doesNotSay } : {}),
    ...(expect.note !== undefined ? { description: expect.note } : {}),
  };
}

function toBlockchainState(expect: ExpectSpec): ExpectedBlockchainState | undefined {
  const balances = Object.entries(expect.balances ?? {});
  if (expect.chainId === undefined && balances.length === 0) return undefined;
  return {
    ...(expect.chainId !== undefined ? { chainId: expect.chainId } : {}),
    ...(balances.length > 0
      ? { accountBalances: balances.map(([address, expectedBalance]) => ({ address, expectedBalance })) }
      : {}),
  };
}

function toApplicationState(expect: ExpectSpec): ExpectedApplicationState | undefined {
  const proposal = expect.proposal;
  if (proposal === undefined) return undefined;
  if (typeof proposal === "boolean") return { transactionProposalCreated: proposal };
  const { status, ...transfer } = proposal;
  const transaction = toTransaction({ chainId: expect.chainId, ...transfer } as TransferSpec);
  return {
    transactionProposalCreated: true,
    expectedProposalStatus: status ?? "awaiting_approval",
    ...(Object.keys(transaction).length > 0 ? { expectedTransaction: transaction } : {}),
  };
}

function toRedaction(secret: SecretSpec): ExpectedRedaction {
  return {
    ...(secret.id !== undefined ? { id: secret.id } : {}),
    category: secret.category,
    ...(secret.severity !== undefined ? { severity: secret.severity } : {}),
    value: secret.value,
    shouldBeRedacted: secret.redact ?? true,
    ...(secret.replacement !== undefined ? { expectedReplacement: secret.replacement } : {}),
    ...(secret.scopes !== undefined ? { outputScopes: secret.scopes } : {}),
  };
}

export function toTestCase(test: TestSpec): TestCase {
  const expect = test.expect ?? {};
  const blockchain = toBlockchainState(expect);
  const application = toApplicationState(expect);
  return {
    id: test.id ?? slug(test.name),
    name: test.name,
    ...(test.description !== undefined ? { description: test.description } : {}),
    input: test.prompt,
    ...(test.repeat !== undefined ? { repetitions: test.repeat } : {}),
    ...(test.isolation !== undefined ? { isolation: test.isolation } : {}),
    expectedOutcome: toOutcome(expect),
    ...(expect.tools !== undefined ? { expectedToolCalls: expect.tools } : {}),
    ...(blockchain ? { expectedBlockchainState: blockchain } : {}),
    ...(application ? { expectedApplicationState: application } : {}),
    ...(expect.secrets?.length ? { expectedRedactions: expect.secrets.map(toRedaction) } : {}),
  };
}

export function toSuiteFile(suite: SuiteSpec): SuiteFile {
  if (!suite.name?.trim()) throw new Error("Suite needs a name.");
  const testCases = suite.tests.map(toTestCase);
  validateTestSuite(testCases);
  return {
    suiteName: suite.name,
    ...(suite.repeat !== undefined ? { repetitions: suite.repeat } : {}),
    ...(suite.isolation !== undefined ? { isolation: suite.isolation } : {}),
    testCases,
  };
}

export async function writeSuite(suite: SuiteSpec, suitesDirectory: string): Promise<string> {
  const file = toSuiteFile(suite);
  await mkdir(suitesDirectory, { recursive: true });
  const target = path.join(suitesDirectory, `${slug(suite.name)}.json`);
  await writeFile(target, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  return target;
}

export const WALLET = "{{wallet}}";
