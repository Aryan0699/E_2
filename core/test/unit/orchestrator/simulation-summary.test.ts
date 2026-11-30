import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildSimulationSummary } from '../../../src/orchestrator/index.js';
import type { SimulationReport } from '../../../src/simulator/index.js';
import { reportFor } from './fakes.js';

const TOKEN = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const START = 10n ** 22n;

/** Cumulative report for steps 1..n, as the simulator returns it. */
function cumulative(n: number, nativeAfter: bigint, gas: string[], tokenAfter?: bigint): SimulationReport {
  const base = reportFor(n);
  const steps = base.steps.map((step, offset) => ({ ...step, estimatedGasCost: gas[offset]!, maxGasCost: gas[offset]! }));
  const total = gas.slice(0, n).reduce((sum, value) => sum + BigInt(value), 0n).toString();
  return {
    ...base,
    steps,
    gas: { estimated: total, maximum: total },
    accountState: {
      native: { before: START.toString(), after: nativeAfter.toString(), change: (nativeAfter - START).toString() },
      tokens: tokenAfter === undefined
        ? []
        : [{ token: TOKEN, symbol: 'USDC', decimals: 6, before: '1000', after: tokenAfter.toString(), change: (tokenAfter - 1000n).toString() }],
    },
  };
}

test('splits cumulative reports into what each step did on its own', () => {
  // The run from the real two-transfer example: 0.1 ETH then 0.2 ETH, gas per step.
  const gas = ['39375000000000', '37081340625000'];
  const afterStep1 = START - 100_000_000_000_000_000n - 39_375_000_000_000n;
  const afterStep2 = afterStep1 - 200_000_000_000_000_000n - 37_081_340_625_000n;
  const summary = buildSimulationSummary([cumulative(1, afterStep1, gas), cumulative(2, afterStep2, gas)], { pid: 44641 });

  assert.deepEqual(summary, {
    simulation: {
      chainId: 31337,
      blockNumber: '100',
      forkPid: 44641,
      steps: 2,
      allSucceeded: true,
      failedStep: null,
      balanceChangesExplained: true,
      notices: ['recipient_is_contract'],
    },
    steps: [
      {
        step: 1, kind: 'native_transfer', status: 'success', reasonCode: null, gasUsed: '21000',
        gasCost: '39375000000000', maxGasCost: '39375000000000', nativeChange: '-100039375000000000', tokenChanges: [],
      },
      {
        step: 2, kind: 'native_transfer', status: 'success', reasonCode: null, gasUsed: '21000',
        gasCost: '37081340625000', maxGasCost: '37081340625000', nativeChange: '-200037081340625000', tokenChanges: [],
      },
    ],
    total: {
      nativeChange: '-300076456340625000',
      gasCost: '76456340625000',
      maxGasCost: '76456340625000',
      tokenChanges: [],
    },
  });
});

test('token changes are per step, and the per-step changes add up to the total', () => {
  const gas = ['10', '10', '10'];
  const reports = [
    cumulative(1, START - 10n, gas),            // ETH-only step: token not yet seen
    cumulative(2, START - 20n, gas, 900n),      // first token step: 1000 → 900
    cumulative(3, START - 30n, gas, 650n),      // second token step: 900 → 650
  ];
  const summary = buildSimulationSummary(reports)!;

  assert.deepEqual(summary.steps.map((step) => step.tokenChanges.map((change) => change.change)), [[], ['-100'], ['-250']]);
  assert.deepEqual(summary.total.tokenChanges, [{ token: TOKEN, symbol: 'USDC', decimals: 6, change: '-350' }]);
  const nativeSum = summary.steps.reduce((sum, step) => sum + BigInt(step.nativeChange), 0n);
  assert.equal(nativeSum.toString(), summary.total.nativeChange);
  assert.equal(summary.simulation.forkPid, null);
});

test('a failed last step is reported with its status and the run outcome', () => {
  const failed = reportFor(2, {
    outcome: { allSucceeded: false, failedStep: 2 },
    steps: [reportFor(1).steps[0]!, { ...reportFor(1).steps[0]!, index: 2, status: 'rejected', reasonCode: 'not_enough_eth', gasUsed: '0', estimatedGasCost: '0', maxGasCost: '0' }],
  });
  const summary = buildSimulationSummary([reportFor(1), failed])!;
  assert.equal(summary.simulation.allSucceeded, false);
  assert.equal(summary.simulation.failedStep, 2);
  assert.deepEqual([summary.steps[1]?.status, summary.steps[1]?.reasonCode], ['rejected', 'not_enough_eth']);
});

test('no reports means no summary', () => {
  assert.equal(buildSimulationSummary([]), null);
});

test('uses final cumulative event evidence without repeating events or carrying over rolled-back steps', () => {
  const event = {
    token: TOKEN,
    from: '0x1000000000000000000000000000000000000001',
    to: '0x2000000000000000000000000000000000000002',
    value: '99',
  };
  const gas = ['10', '10'];
  const first = cumulative(1, START - 10n, gas, 901n);
  const second = cumulative(2, START - 20n, gas, 850n);
  const original = { ...first, steps: [{ ...first.steps[0]!, transfers: [event] }] };
  const final = { ...second, steps: [original.steps[0]!, { ...second.steps[1]!, transfers: [{ ...event, value: '51' }] }] };
  const summary = buildSimulationSummary([original, final])!;
  assert.deepEqual(summary.steps.map((step) => step.transfers?.map((transfer) => transfer.value)), [['99'], ['51']]);
  assert.equal(summary.total.tokenChanges[0]?.change, '-150');

  const afterRollback = { ...final, steps: [second.steps[0]!, final.steps[1]!] };
  assert.equal(buildSimulationSummary([original, afterRollback])?.steps[0]?.transfers, undefined);
});
