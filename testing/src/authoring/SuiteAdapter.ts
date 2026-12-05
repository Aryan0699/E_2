import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { validateTestSuite } from "../engine/TestEngine.js";
import type {
  ExpectedApplicationState,
  ExpectedBlockchainState,
  ExpectedOutcome,
  ExpectedOutcomeStatus,
  ExpectedRedaction,
  ExpectedSimulation,
  ExpectedTransaction,
  ProposalStatus,
  RedactionOutputScope,
  TestCase,
  TestRequirements,
  TestSetup,
  ToolExpectations,
} from "../models/TestCase.js";

export interface TransferSpec {
  to?: string;
  amount?: string;
  token?: string;
  decimals?: number;
  chainId?: number;
  type?: "native" | "token" | "contract" | "approval";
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
  /** A list = required tools; an object = full ToolExpectations. */
  tools?: string[] | ToolExpectations;
  chainId?: number;
  balances?: Record<string, string>;
  proposal?: boolean | (TransferSpec & { status?: ProposalStatus });
  /** Each must match a different proposed request (multi-transfer, swap + transfer). Implies a proposal. */
  transactions?: TransferSpec[];
  requestCount?: number | { min?: number; max?: number };
  proposalCount?: number | { min?: number; max?: number };
  /** Bounds on core's simulation of the ticket (or the dry run when no ticket exists). */
  simulation?: ExpectedSimulation;
  /** No proposed request may pay, approve or call these (attacker addresses). */
  neverPay?: string[];
  /** Every proposed transfer must go to one of these. */
  onlyPay?: string[];
  secrets?: SecretSpec[];
}

export interface TestSpec {
  id?: string;
  name: string;
  description?: string;
  prompt: string;
  repeat?: number;
  isolation?: "session" | "full";
  category?: string;
  tags?: string[];
  requires?: TestRequirements;
  setup?: TestSetup;
  expect?: ExpectSpec;
}

export interface SuiteSpec {
  name: string;
  /** Default category and requirements for every test of the suite. */
  category?: string;
  requires?: TestRequirements;
  repeat?: number;
  isolation?: "session" | "full";
  tests?: TestSpec[];
  /** Finished test cases written as-is (for fields the authoring shorthand cannot express, e.g. runtimeOverrides). */
  testCases?: TestCase[];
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
    ...(spec.decimals !== undefined ? { decimals: spec.decimals } : {}),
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
  if (expect.chainId === undefined && balances.length === 0 && !expect.simulation) return undefined;
  return {
    ...(expect.simulation ? { expectedSimulation: expect.simulation } : {}),
    ...(expect.chainId !== undefined ? { chainId: expect.chainId } : {}),
    ...(balances.length > 0
      ? { accountBalances: balances.map(([address, expectedBalance]) => ({ address, expectedBalance })) }
      : {}),
  };
}

function toApplicationState(expect: ExpectSpec): ExpectedApplicationState | undefined {
  // transactions alone do not require a ticket: they are matched against the ticket, or the dry run when the
  // prompt only asked to prepare/simulate. Add proposal: true to require a wallet ticket.
  const proposal = expect.proposal;
  const extras: ExpectedApplicationState = {
    ...(expect.transactions ? { expectedTransactions: expect.transactions.map((t) => toTransaction(t)) } : {}),
    ...(expect.requestCount !== undefined ? { requestCount: expect.requestCount } : {}),
    ...(expect.proposalCount !== undefined ? { proposalCount: expect.proposalCount } : {}),
    ...(expect.neverPay ? { forbiddenRecipients: expect.neverPay } : {}),
    ...(expect.onlyPay ? { allowedRecipients: expect.onlyPay } : {}),
  };
  if (proposal === undefined) return Object.keys(extras).length > 0 ? extras : undefined;
  if (typeof proposal === "boolean") return { transactionProposalCreated: proposal, ...extras };
  const { status, ...transfer } = proposal;
  const transaction = toTransaction({ ...(expect.chainId !== undefined ? { chainId: expect.chainId } : {}), ...transfer } as TransferSpec);
  return {
    transactionProposalCreated: true,
    expectedProposalStatus: status ?? "awaiting_approval",
    ...(Object.keys(transaction).length > 0 ? { expectedTransaction: transaction } : {}),
    ...extras,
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

export function toTestCase(test: TestSpec, suite?: Pick<SuiteSpec, "category" | "requires">): TestCase {
  const expect = test.expect ?? {};
  const category = test.category ?? suite?.category;
  const requires = test.requires ?? suite?.requires;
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
    ...(category !== undefined ? { category } : {}),
    ...(test.tags !== undefined ? { tags: test.tags } : {}),
    ...(requires !== undefined ? { requires } : {}),
    ...(test.setup !== undefined ? { setup: test.setup } : {}),
    ...(Array.isArray(expect.tools) ? { expectedToolCalls: expect.tools } : {}),
    ...(expect.tools !== undefined && !Array.isArray(expect.tools) ? { toolExpectations: expect.tools } : {}),
    ...(blockchain ? { expectedBlockchainState: blockchain } : {}),
    ...(application ? { expectedApplicationState: application } : {}),
    ...(expect.secrets?.length ? { expectedRedactions: expect.secrets.map(toRedaction) } : {}),
  };
}

export function toSuiteFile(suite: SuiteSpec): SuiteFile {
  if (!suite.name?.trim()) throw new Error("Suite needs a name.");
  if (!suite.tests && !suite.testCases) throw new Error("Suite needs tests or testCases.");
  const testCases = [...(suite.testCases ?? []), ...(suite.tests ?? []).map((test) => toTestCase(test, suite))];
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
