// The report is built from what the tools reported, never from the model's wording. These cover the part that makes
// that readable: each failed test carries the sentence its own author wrote (reports.tests.intents) and the reason
// the test runner gave, so the UI never has to guess what a check was for from its function name.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildRiskReport, riskSummaryLines } from '../../../src/contracts/risk.js';

const reports = {
  tests: {
    total: 6,
    failed: ['test_llm_only_owner_withdraws_after_deadline', 'test_perm_mint_stranger_reverts'],
    harness_failed: ['test_llm_refund_path'],
    intents: {
      test_llm_only_owner_withdraws_after_deadline: 'Only the owner can withdraw the funds, and only after the deadline.',
      test_perm_mint_stranger_reverts: 'Only the allowed role can "mint": a stranger is refused.',
      test_llm_refund_path: 'A backer gets their contribution back when the goal is missed.',
    },
    failure_reasons: {
      test_llm_only_owner_withdraws_after_deadline: 'assertion failed: withdraw as stranger should revert',
      test_perm_mint_stranger_reverts: 'call did not revert',
      test_llm_refund_path: 'SETUP: contribute as backer failed',
    },
    blind_tests: 2,
  },
  slither: { ran: true, findings: [] },
};

test('an LLM-written test is explained with its own sentence, not with its function name', () => {
  const r = buildRiskReport(reports);
  const llm = r.failedTests.find((t) => t.name === 'test_llm_only_owner_withdraws_after_deadline');
  assert.ok(llm);
  assert.equal(llm.intent, 'Only the owner can withdraw the funds, and only after the deadline.');
  // The name-derived wording ("a requirement did not hold: only owner withdraws...") must not be what is shown.
  assert.equal(llm.meaning, 'Only the owner can withdraw the funds, and only after the deadline.');
  assert.equal(llm.reason, 'assertion failed: withdraw as stranger should revert');
});

test('a template test keeps its hand-written explanation and carries the intent beside it', () => {
  const r = buildRiskReport(reports);
  const template = r.failedTests.find((t) => t.name === 'test_perm_mint_stranger_reverts');
  assert.ok(template);
  assert.equal(template.kind, 'security');
  assert.match(template.meaning, /mint/);
  assert.notEqual(template.meaning, template.intent);
  assert.equal(template.intent, 'Only the allowed role can "mint": a stranger is refused.');
});

test('setup-broken tests also carry their intent, and are never counted as failures', () => {
  const r = buildRiskReport(reports);
  assert.equal(r.testsFailed, 2);
  assert.equal(r.testsPassed, 3); // 6 total - 2 failed - 1 setup-broken
  const setup = r.harnessDetails?.find((t) => t.name === 'test_llm_refund_path');
  assert.ok(setup);
  assert.equal(setup.kind, 'setup');
  assert.equal(setup.intent, 'A backer gets their contribution back when the goal is missed.');
});

test('counts the report card shows come straight from the tool output', () => {
  const r = buildRiskReport(reports);
  assert.equal(r.blindTests, 2);
  assert.equal(r.slitherRan, true);
  assert.equal(r.securityFindings.length, 0);
});

test('a scanner that did not run is reported as not scanned, never as nothing found', () => {
  const r = buildRiskReport({ tests: { total: 3, failed: [] }, slither: { ran: false, findings: [] } });
  assert.equal(r.slitherRan, false);
  const lines = riskSummaryLines(r).join(' ');
  assert.match(lines, /did not run/);
  assert.doesNotMatch(lines, /reported no issues/);
});

test('reports stored before intents existed still build', () => {
  const r = buildRiskReport({ tests: { total: 2, failed: ['test_flow_withdraw_out'] } });
  assert.equal(r.failedTests.length, 1);
  assert.equal(r.failedTests[0]?.intent, undefined);
  assert.ok(r.failedTests[0]?.meaning);
});
