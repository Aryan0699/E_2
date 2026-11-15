import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ExecutionIntentSchema,
  SimulatorError,
  SimulatorService,
  type ExecutionIntent,
  type SimulationReport,
  type Simulator,
} from '../../../src/simulator/index.js';

function intent(type: 'eoa' | 'simple' | 'kernel'): ExecutionIntent {
  return ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'service-1',
    chainId: 31337,
    account: { type, address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' },
    steps: [{
      kind: 'native_transfer',
      to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      value: '1',
      data: '0x',
    }],
  });
}

class RecordingSimulator implements Simulator {
  readonly calls: ExecutionIntent[] = [];
  async simulate(value: ExecutionIntent): Promise<SimulationReport> {
    this.calls.push(value);
    return { requestId: value.requestId } as SimulationReport;
  }
}

test('dispatches EOA intents to the EOA simulator', async () => {
  const eoa = new RecordingSimulator();
  const report = await new SimulatorService({ eoa }).simulate(intent('eoa'));
  assert.equal(report.requestId, 'service-1');
  assert.equal(eoa.calls.length, 1);
});

test('rejects smart-account intents until their simulators exist', async () => {
  const eoa = new RecordingSimulator();
  for (const type of ['simple', 'kernel'] as const) {
    await assert.rejects(
      new SimulatorService({ eoa }).simulate(intent(type)),
      (error: unknown) => error instanceof SimulatorError && error.code === 'INVALID_INTENT',
    );
  }
  assert.equal(eoa.calls.length, 0);
});

test('rejects malformed input before dispatch without leaking it', async () => {
  const eoa = new RecordingSimulator();
  await assert.rejects(
    new SimulatorService({ eoa }).simulate({ version: '1', secret: 'private-note' } as never),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'INVALID_INTENT'
      && !JSON.stringify(error.toPayload()).includes('private-note'),
  );
  assert.equal(eoa.calls.length, 0);
});
