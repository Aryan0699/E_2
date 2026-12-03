import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildRiskReport, describeFailedTest } from '../../../src/contracts/risk.js';

test('a clean custom contract still carries the baseline risk of unaudited code', () => {
  const r = buildRiskReport({ tests: { total: 10, failed: [] }, mutation: { surviving_in_functions: [] } });
  assert.equal(r.score, 10);
  assert.equal(r.level, 'low');
  assert.equal(r.testsPassed, 10);
});

test('failed tests that should have refused something weigh most', () => {
  const r = buildRiskReport({ tests: { total: 10, failed: ['test_perm_mint_stranger_reverts', 'testFuzz_stranger_withdraw'] }, mutation: { surviving_in_functions: ['mint'] } }, ['R2']);
  assert.equal(r.level, 'high');
  assert.equal(r.failedTests.length, 2);
  assert.ok(r.failedTests.every((t) => t.severity === 'high'));
  assert.deepEqual(r.weaklyTestedFunctions, ['mint']);
  assert.deepEqual(r.untestedRequirements, ['R2']);
});

test('the score is bounded and a run with no tests is penalised', () => {
  const many = Array.from({ length: 30 }, (_, i) => `test_forbidden_x${i}_stranger`);
  assert.ok(buildRiskReport({ tests: { total: 30, failed: many } }).score <= 100);
  const none = buildRiskReport({});
  assert.ok(none.notes.includes('No tests ran.'));
  assert.equal(none.score, 30);
});

test('test names are explained in plain words', () => {
  assert.match(describeFailedTest('test_perm_transfer_tokenholder_succeeds').meaning, /tokenholder.*transfer/);
  assert.equal(describeFailedTest('test_perm_mint_stranger_reverts').severity, 'high');
});

test('scanner findings are scored, listed and stripped of temp-file paths', () => {
  const r = buildRiskReport({
    tests: { total: 8, failed: [] },
    slither: { findings: [{ impact: 'High', check: 'uninitialized-state', description: 'Hyperion._balanceCheckpoints (artifacts/tmp_slither/tmpab/Contract.sol#24) is never initialized.' }, { impact: 'Low', check: 'x', description: 'ignored' }] },
  });
  assert.equal(r.securityFindings.length, 1);
  assert.ok(!r.securityFindings[0]!.description.includes('tmp_slither'));
  assert.equal(r.score, 30); // 10 baseline + 20 for one High finding
  assert.equal(r.level, 'medium');
});

test('coverage gaps alone never lift a contract whose tests all pass out of "low", and say nothing was found', async () => {
  const { riskSummaryLines } = await import('../../../src/contracts/risk.js');
  const r = buildRiskReport({ tests: { total: 17, failed: [] }, slither: { findings: [] }, mutation: { surviving_in_functions: ['a', 'b', 'c', 'd', 'e', 'f'] } },
    ['R1', 'R2', 'R3', 'R4', 'R5']);
  assert.equal(r.score, 24);
  assert.equal(r.level, 'low');
  const text = riskSummaryLines(r).join('\n');
  assert.match(text, /Nothing wrong was found/);
  assert.ok(!/Partly checked/.test(text));
});

test('tests-decide mode shows mapping notes and untested fixtures without scoring them', async () => {
  const { riskSummaryLines } = await import('../../../src/contracts/risk.js');
  const reports = { tests: { total: 8, failed: [] }, review_mode: 'tests',
    mapping_advisory: { problems: ['R3 maps to madeUp, which the contract does not declare or inherit'] },
    fixtures_dropped: [{ action: 'refund', reason: 'fixture refund calls refundAll, which is not in the ABI' }] };
  const r = buildRiskReport(reports);
  assert.equal(r.score, buildRiskReport({ tests: { total: 8, failed: [] } }).score);
  assert.equal(r.reviewMode, 'tests');
  const text = riskSummaryLines(r).join('\n');
  assert.match(text, /Not tested: 1 action\(s\).*refund/);
  assert.match(text, /Structure notes .*madeUp/);
  assert.match(text, /Review mode: tests-decide/);
  // Gate mode (and reports stored before this existed) render exactly as before.
  assert.doesNotMatch(riskSummaryLines(buildRiskReport({ tests: { total: 8, failed: [] } })).join('\n'), /Review mode|Structure notes|Not tested/);
});
