/**
 * Runs six deterministic orchestration cases and writes the exact policy decisions,
 * simulator fixture reports, and saved database JSON to one reviewable file.
 *
 * Run from core/: node --import tsx test/end-to-end/orchestrator/generate-policy-flow-cases.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { closeDatabase, initDatabase, queryOne } from '../../../src/db/index.js';
import { createPolicyEngineAdapter, type PolicyDecisionRecord } from '../../../src/orchestrator/adapters/policy-engine.adapter.js';
import { createOrchestrator, type OrchestratorResult } from '../../../src/orchestrator/index.js';
import { parsePhoneBook, parseUserConfigurables, type UserConfigurables } from '../../../src/policy/index.js';
import { getOrchestratorRun, saveOrchestratorRun } from '../../../src/repositories/orchestrator-runs/index.js';
import { ExecutionIntentSchema, hashExecutionIntent, type ExecutionIntent } from '../../../src/simulator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { CONTEXT, Harness, RESOLVED, cut, reportFor } from '../../unit/orchestrator/fakes.js';
import { dummyTransactionHistory } from '../../unit/policy/transaction-history.fixture.js';

const CHAIN_ID = 31337;
const ALLOWED = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const BLOCKED = '0x3333333333333333333333333333333333333333';
const NOW_NS = 1_800_000_000_000_000_000n;
const REPORT_PATH = path.resolve('test/end-to-end/orchestrator/ORCHESTRATOR_FLOW_CASES.json');

interface Case {
  readonly name: string;
  readonly amounts: readonly bigint[];
  readonly blockedStep?: number;
  readonly promptLimit: string;
  readonly gasLimit: string;
  readonly dailyLimit?: string;
  readonly monthlyLimit?: string;
  readonly expectedStatus: OrchestratorResult['status'];
  readonly expectedSimulations: number;
  readonly expectedPreBatch: boolean;
  readonly expectedPre: readonly boolean[];
  readonly expectedPost: readonly boolean[];
  readonly expectedPostFailures?: readonly number[];
}

const cases: readonly Case[] = [
  { name: '01_prompt_limit_denied_before_loop', amounts: [4n, 4n], promptLimit: '7', gasLimit: '100000', expectedStatus: 'pre_policy_denied', expectedSimulations: 0, expectedPreBatch: false, expectedPre: [], expectedPost: [] },
  { name: '02_blocked_recipient_stops_at_step_2', amounts: [3n, 3n, 3n], blockedStep: 2, promptLimit: '20', gasLimit: '100000', expectedStatus: 'pre_policy_denied', expectedSimulations: 1, expectedPreBatch: true, expectedPre: [true, false], expectedPost: [true] },
  { name: '03_post_gas_denials_continue_to_step_3', amounts: [3n, 3n, 3n], promptLimit: '20', gasLimit: '30000', expectedStatus: 'post_policy_denied', expectedSimulations: 3, expectedPreBatch: true, expectedPre: [true, true, true], expectedPost: [true, false, false], expectedPostFailures: [2, 3] },
  { name: '04_all_checks_pass', amounts: [3n, 3n], promptLimit: '20', gasLimit: '100000', expectedStatus: 'execution_succeeded', expectedSimulations: 2, expectedPreBatch: true, expectedPre: [true, true], expectedPost: [true, true] },
  { name: '05_daily_limit_denied_before_loop', amounts: [3n, 3n], promptLimit: '20', gasLimit: '100000', dailyLimit: '10', expectedStatus: 'pre_policy_denied', expectedSimulations: 0, expectedPreBatch: false, expectedPre: [], expectedPost: [] },
  { name: '06_monthly_limit_denied_before_loop', amounts: [3n, 3n], promptLimit: '20', gasLimit: '100000', monthlyLimit: '14', expectedStatus: 'pre_policy_denied', expectedSimulations: 0, expectedPreBatch: false, expectedPre: [], expectedPost: [] },
];

function intentFor(testCase: Case): ExecutionIntent {
  return ExecutionIntentSchema.parse({
    version: '1', requestId: testCase.name, chainId: CHAIN_ID, account: RESOLVED.account,
    steps: testCase.amounts.map((amount, index) => ({
      kind: 'native_transfer',
      to: index + 1 === testCase.blockedStep ? BLOCKED : ALLOWED,
      value: amount.toString(), data: '0x',
    })),
  });
}

function userFor(testCase: Case): UserConfigurables {
  return parseUserConfigurables({
    version: '1', supportedOperations: ['native_transfer'], allowedChains: [CHAIN_ID],
    maximumTransactionAmounts: [{ chainId: CHAIN_ID, asset: 'native', amount: '10' }],
    maximumPromptAmounts: [{ chainId: CHAIN_ID, asset: 'native', amount: testCase.promptLimit }],
    maximumGasCosts: [{ chainId: CHAIN_ID, amount: testCase.gasLimit }],
    dailySpendingLimits: testCase.dailyLimit
      ? [{ chainId: CHAIN_ID, asset: 'native', amount: testCase.dailyLimit }]
      : [],
    monthlySpendingLimits: testCase.monthlyLimit
      ? [{ chainId: CHAIN_ID, asset: 'native', amount: testCase.monthlyLimit }]
      : [],
    autopay: { enabled: false, maximumTransactionAmount: '0' },
  });
}

function reportForCase(intent: ExecutionIntent, stepIndex: number) {
  const spent = intent.steps.slice(0, stepIndex).reduce((sum, step) => sum + BigInt(step.value), 0n);
  return reportFor(stepIndex, {
    requestId: intent.requestId,
    intentHash: hashExecutionIntent(cut(intent, stepIndex)),
    account: intent.account,
    gas: { estimated: String(21_000 * stepIndex), maximum: String(21_000 * stepIndex) },
    accountState: {
      native: { before: '100', after: (100n - spent).toString(), change: `-${spent}` },
      tokens: [],
    },
  });
}

function parseColumn(value: string | null): unknown {
  return value === null ? null : JSON.parse(value) as unknown;
}

async function main(): Promise<void> {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-flow-cases-')));
  const history = dummyTransactionHistory();
  try {
    const config = testConfig({ APP_DB_PATH: path.join(temp, 'app.db') });
    initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
    history.insert({
      id: 'prior-transaction', userId: CONTEXT.userId, walletAddress: CONTEXT.walletId, chainId: CHAIN_ID,
      asset: 'native', amount: '5', timestampNs: NOW_NS - 3_600_000_000_000n,
    });
    history.insert({
      id: 'ten-days-ago', userId: CONTEXT.userId, walletAddress: CONTEXT.walletId, chainId: CHAIN_ID,
      asset: 'native', amount: '5', timestampNs: NOW_NS - 10n * 86_400_000_000_000n,
    });
    const output = [];

    for (const testCase of cases) {
      const intent = intentFor(testCase);
      const user = userFor(testCase);
      const phoneBook = parsePhoneBook({ version: '1', blocked: [{ address: BLOCKED, reason: 'Blocked in test phone book' }] });
      const decisions: PolicyDecisionRecord[] = [];
      const harness = new Harness();
      harness.resolve = () => intent;
      harness.runStep = (stepIndex) => reportForCase(intent, stepIndex);
      const policyEngine = createPolicyEngineAdapter({
        user, phoneBook, history: history.history, nowNs: () => NOW_NS,
        onDecision: (decision) => decisions.push(decision),
      });
      const run = await createOrchestrator({
        ...harness.dependencies(), policyEngine, newRunId: () => testCase.name,
      }).run(intent, CONTEXT);
      const id = saveOrchestratorRun({ run, raw: intent, context: CONTEXT, now: 1_000 });
      const stored = getOrchestratorRun(id);
      const row = queryOne<{
        status: string; raw_json: string; final_json: string;
      }>('SELECT status, raw_json, final_json FROM orchestrator_runs WHERE id = ?', [id]);
      assert.ok(row && stored, 'the run must be saved');
      assert.equal(run.result.status, testCase.expectedStatus);
      assert.equal(harness.count('sim'), testCase.expectedSimulations);
      assert.equal(decisions.find((decision) => decision.stepIndex === null)?.result.success, testCase.expectedPreBatch);
      assert.deepEqual(decisions.filter((decision) => decision.stage === 'pre_policy' && decision.stepIndex !== null).map((decision) => decision.result.success), testCase.expectedPre);
      assert.deepEqual(decisions.filter((decision) => decision.stage === 'post_policy').map((decision) => decision.result.success), testCase.expectedPost);
      assert.deepEqual(stored.final.result, run.result);
      assert.deepEqual(stored.raw, intent);
      assert.deepEqual(parseColumn(row.raw_json), intent);
      assert.deepEqual((parseColumn(row.final_json) as { result: OrchestratorResult }).result, run.result);
      if (testCase.expectedPostFailures) {
        assert.equal(run.result.status, 'post_policy_denied');
        assert.deepEqual(run.result.failures.map((failure) => failure.stepIndex), testCase.expectedPostFailures);
        assert.equal(harness.count('approval'), 0);
        assert.equal(harness.count('wallet'), 0);
      }
      output.push({
        case: testCase.name,
        input: {
          rawIntent: intent, userConfigurables: user, phoneBook,
          transactionHistoryRows: testCase.dailyLimit || testCase.monthlyLimit
            ? [
              { userId: CONTEXT.userId, walletId: CONTEXT.walletId, chainId: CHAIN_ID, asset: 'native', amount: '5', timestampNs: (NOW_NS - 3_600_000_000_000n).toString() },
              { userId: CONTEXT.userId, walletId: CONTEXT.walletId, chainId: CHAIN_ID, asset: 'native', amount: '5', timestampNs: (NOW_NS - 10n * 86_400_000_000_000n).toString() },
            ]
            : [],
          simulatorFixture: 'Each reached step returns a successful deterministic report with maximum gas cost = 21000 × stepIndex.',
        },
        preBatchPolicy: decisions.find((decision) => decision.stepIndex === null)?.result ?? null,
        loop: run.hostOnly.steps.map((step) => ({
          stepIndex: step.stepIndex,
          access: step.access ?? null,
          prePolicy: decisions.find((decision) => decision.stage === 'pre_policy' && decision.stepIndex === step.stepIndex)?.result ?? null,
          simulator: step.report ?? null,
          postPolicy: decisions.find((decision) => decision.stage === 'post_policy' && decision.stepIndex === step.stepIndex)?.result ?? null,
        })),
        orchestratorResult: run.result,
        database: {
          table: 'orchestrator_runs', status: row.status,
          raw_json: parseColumn(row.raw_json),
          final_json: parseColumn(row.final_json),
        },
        assertions: { statusMatched: true, preBatchMatched: true, preStepDecisionsMatched: true, simulatedStepCountMatched: true, postStepDecisionsMatched: true, databaseMatched: true },
      });
    }

    fs.writeFileSync(REPORT_PATH, `${JSON.stringify({
      note: 'Six executed integration cases. Simulator and access/approval/wallet are deterministic fixtures; pre-batch, pre-policy, post-policy, orchestrator, and encrypted run repository are real.',
      nowEpochNanoseconds: NOW_NS.toString(),
      cases: output,
    }, null, 2)}\n`);
    process.stdout.write(`6/6 policy flow cases passed. Report: ${REPORT_PATH}\n`);
  } finally {
    closeDatabase();
    history.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

await main();
