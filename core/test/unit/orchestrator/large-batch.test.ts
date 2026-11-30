import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSimulationDigest } from '../../../src/orchestrator/simulation-digest.js';
import { ProposeTransactionSchema } from '../../../src/mcp/mcp_tools/propose_transaction.js';
import { SimulationReportSchema } from '../../../src/domain/simulation-report.js';
import { evaluatePrePolicy } from '../../../src/policy/pre-policy.js';
import { toPolicyRequest } from '../../../src/orchestrator/adapters/policy-engine.adapter.js';
import { CONTEXT, RESOLVED, reportFor } from './fakes.js';

test('simulation report, tool schema, policy and LLM digest preserve every item and failure beyond ten', () => {
  const steps = Array.from({ length: 120 }, () => RESOLVED.steps[0]!);
  const input = { ...RESOLVED, steps };
  assert.equal(ProposeTransactionSchema.parse({ steps }).steps.length, 120);
  const report = reportFor(120);
  report.steps[110]!.status = 'rejected';
  report.steps[110]!.reasonCode = 'not_enough_eth';
  report.outcome = { allSucceeded: false, failedStep: 111 };
  assert.equal(SimulationReportSchema.parse(report).outcome.failedStep, 111);
  const digest = buildSimulationDigest([report])!;
  assert.equal(digest.steps.length, 120); assert.equal(digest.failedStep, 111); assert.equal(digest.steps[110]?.status, 'rejected');
  const policy = { version: '1' as const, supportedOperations: [], allowedChains: [], maximumTransactionAmounts: [], maximumGasCosts: [], dailySpendingLimits: [], autopay: { enabled: false, maximumTransactionAmount: '0' } };
  assert.equal(evaluatePrePolicy(toPolicyRequest(input, CONTEXT, steps.map((_, i) => i + 1)), policy, { version: '1', blocked: [] }).success, true);
});
