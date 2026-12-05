import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentDebugInput, agentDebugOutput, flowLog } from '../../../../agents/openai-sdk/src/flow-log.js';
import { buildTxn } from '../../../src/mcp/mcp_tools/build_txn.js';
import { buildSmartTxn } from '../../../src/mcp/mcp_tools/build_smart_txn.js';

test('agent console logs omit prompts, replies, history, tool arguments and provider error details', (t) => {
  const old = process.env.CONSOLE_LOG_MODE;
  t.after(() => { if (old === undefined) delete process.env.CONSOLE_LOG_MODE; else process.env.CONSOLE_LOG_MODE = old; });
  const output: string[] = [];
  t.mock.method(process.stderr, 'write', (value: string) => { output.push(String(value)); return true; });
  t.mock.method(console, 'error', (...values: unknown[]) => { output.push(values.join(' ')); });
  const secret = 'SYNTHETIC_PRIVATE_PAYMENT_0x1234';
  process.env.CONSOLE_LOG_MODE = 'debug';
  agentDebugInput('executor', { turnId: 'turn-1' }, {
    request: secret, history: [{ role: 'user', content: secret }], clarifications: [{ question: secret, answer: secret }],
  });
  agentDebugOutput('executor', {}, JSON.stringify({ kind: 'answer', text: secret }));
  agentDebugOutput('executor', {}, secret);
  process.env.CONSOLE_LOG_MODE = 'all';
  flowLog('minimal-wallet', {}, 'tool.start', { tool: 'build_txn', args: secret, detail: secret, ms: 5 });
  assert.doesNotMatch(output.join('\n'), new RegExp(secret));
  assert.match(output.join('\n'), /requestChars|historyTurns/);
  assert.match(output.join('\n'), /tool=build_txn/);
  assert.match(output.join('\n'), /ms=5/);
});

test('transaction builders return exact amounts without printing them to the terminal', async (t) => {
  const output: unknown[] = [];
  t.mock.method(console, 'error', (...values: unknown[]) => { output.push(values); });
  const to = '0x1111111111111111111111111111111111111111';
  const native = await buildTxn({ to, value: '0.437891' });
  const call = await buildSmartTxn({ to, value: '0.437891', function_name: 'deposit', input_types: [], output_types: [], parameters: [] });
  assert.equal(native.value, '437891000000000000');
  assert.equal(call.value, native.value);
  assert.deepEqual(output, []);
});
