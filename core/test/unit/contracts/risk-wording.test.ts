// The report can never say "found nothing" / "passed" next to a high score: the score carries its reasons, harness
// (setup) failures are separate from real failures, and disclosures reach the user.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildRiskReport, riskSummaryLines } from '../../../src/contracts/risk.js';

test('high score with a clean static scan explains itself and never claims nothing was found', () => {
  const risk = buildRiskReport({
    tests: { total: 12, failed: ['test_perm_withdraw_stranger_reverts', 'test_llm_refund_after_deadline'], harness_failed: ['test_llm_contribute_flow'] },
    mutation: { surviving_in_functions: ['refund'] },
    slither: { findings: [] },
    disclosures: ['Refunds go to the original contributor, not the current holder of the receipt NFT.'],
  });
  assert.ok(risk.score >= 50);
  const text = riskSummaryLines(risk).join('\n');
  assert.ok(!/found nothing/i.test(text));
  assert.match(text, /Behaviour tests: 9 of 11 passed; 2 found a possible problem/);
  assert.match(text, /does NOT mean the contract is safe/);
  assert.match(text, /broke in the test setup itself/);
  assert.match(text, /original contributor/);
  assert.equal(risk.testsPassed, 9); // 12 - 2 real - 1 harness
});

test('reports stored before the new fields still summarize', () => {
  const old = { score: 30, level: 'medium', testsTotal: 3, testsPassed: 3, failedTests: [], securityFindings: [], weaklyTestedFunctions: [], untestedRequirements: [], droppedTests: [], notes: [] };
  assert.ok(riskSummaryLines(old as never).length > 0);
});

test('setup (harness) failures and dropped setup tests never add to the score', () => {
  const base = { tests: { total: 10, failed: ['test_perm_withdraw_stranger_reverts'] }, slither: { findings: [] } };
  const a = buildRiskReport(base);
  const b = buildRiskReport({ ...base, tests: { ...base.tests, harness_failed: ['test_llm_contribute_flow', 'test_llm_refund_flow'] }, positive_tests_dropped: ['test_perm_buy_backer_succeeds'] });
  assert.equal(b.score, a.score);
  const text = riskSummaryLines(b).join('\n');
  assert.match(text, /Not vulnerabilities: .*do not count as failed tests or towards the risk level/);
  assert.ok(!/did not revert|forbidden action|unauthorised/i.test(text.split('broke in the test setup')[1] ?? ''), 'no vulnerability wording for setup failures');
});

test('each failure says what kind it is, what should happen, what happened, the effect and what to do', () => {
  const risk = buildRiskReport({ tests: { total: 5, failed: ['test_perm_withdraw_stranger_reverts'], harness_failed: ['test_llm_contribute_flow'] } });
  const [f] = risk.failedTests;
  assert.equal(f!.kind, 'security');
  assert.match(f!.meaning, /someone with no special role was able to call "withdraw"/i);
  for (const field of [f!.expected, f!.actual, f!.impact, f!.action]) assert.ok(field && field.length > 10);
  assert.equal(risk.harnessDetails![0]!.kind, 'setup');
  const text = riskSummaryLines(risk).join('\n');
  assert.match(text, /\[Security risk in the contract\].*Should happen:.*What happened:.*Effect on your contract:.*What to do:/);
  assert.match(text, /\[Test setup problem \(not a contract bug\)\].*"contribute flow" has not been verified/);
});

test('stored reports without explanations still get them in the summary', () => {
  const old = { score: 40, level: 'medium', testsTotal: 3, testsPassed: 2, failedTests: [{ name: 'test_flow_refund_to_backer', meaning: 'old text', severity: 'medium' }],
    securityFindings: [], weaklyTestedFunctions: [], untestedRequirements: [], droppedTests: [], notes: [] };
  assert.match(riskSummaryLines(old as never).join('\n'), /\[Contract doesn't do what you asked\] old text\. Should happen:/);
});

test('the same failure is never explained twice', () => {
  const risk = buildRiskReport({ tests: { total: 5, failed: ['test_flow_claimRefund_out', 'test_flow_claimRefund_out'] } });
  const lines = riskSummaryLines(risk).filter((l) => l.includes('claimRefund out'));
  assert.equal(lines.length, 1);
});

test('the report never shows a number score or points', () => {
  const risk = buildRiskReport({ tests: { total: 6, failed: ['test_perm_withdraw_stranger_reverts'] }, mutation: { surviving_in_functions: ['a'] } }, ['R1']);
  const text = riskSummaryLines(risk).join('\n');
  assert.ok(!/\/100|\(\+\d+\)|score/i.test(text), text);
  assert.match(text, /^Overall risk: (low|medium|high)\.\n/);
});

test('disclosures are shown and removed empty AI-written tests are reported', () => {
  const risk = buildRiskReport({ tests: { total: 4, failed: [], blind_tests_vacuous: ['test_llm_x'] }, disclosures: ['Refunds go to the payer.'] });
  const text = riskSummaryLines(risk).join('\n');
  assert.match(text, /Behaviour to know before deploying: Refunds go to the payer\./);
  assert.match(text, /1 AI-written test\(s\) were removed because they did not actually check anything/);
});

test('the report has no "Why" list, no "Not tested yet" line and no "AI notes" label', () => {
  const risk = buildRiskReport({ tests: { total: 18, failed: [] }, mutation: { surviving_in_functions: ['claimRefund'] }, disclosures: ['Refunds are full.'] }, ['R1', 'R2']);
  const text = riskSummaryLines(risk).join('\n');
  assert.ok(!/Why:|Not tested yet|AI's own notes|it is unaudited AI-generated code;?\s*$/m.test(text.split('\n')[0]!), text);
  assert.ok(!/Not tested yet|AI's own notes/.test(text), text);
  assert.ok(!/Partly checked/.test(text), text);
});
