// Redaction of chain reads for the model, blocked-message storage, and the telemetry event mapping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactForChat, type NumberSaver } from '../../../src/mcp/mcp_tools/read_chain.js';
import { telemetryRow, recordTurnEvent } from '../../../src/chat/turn-events.js';

function saverFor(): { save: NumberSaver; saved: string[] } {
  const saved: string[] = [];
  return { saved, save: (value) => {
    const text = typeof value === 'bigint' ? value.toString() : typeof value === 'string' && value.startsWith('0x') ? BigInt(value).toString() : String(value);
    saved.push(text);
    return `<Placeholder_Number${saved.length}>`;
  } };
}

test('contract_read numeric results (balanceOf) become placeholders; exact digits are saved', () => {
  const { save, saved } = saverFor();
  const balance = 123456789012345678901234567890n; // far above 2^53
  const out = redactForChat({ operation: 'contract_read', data: { action: 'read_function', function_name: 'balanceOf', args: ['0xabc'], result: balance } }, save, () => true);
  assert.equal((out.data as Record<string, unknown>).result, '<Placeholder_Number1>');
  assert.equal(saved[0], '123456789012345678901234567890');
  assert.deepEqual((out.data as Record<string, unknown>).args, ['0xabc']);
});

test('contract_read tuple results mask numbers but keep addresses and booleans', () => {
  const { save } = saverFor();
  const out = redactForChat({ operation: 'contract_read', data: { action: 'read_function', result: ['0x00000000000000000000000000000000000000aa', 5n, true] } }, save, () => true);
  assert.deepEqual((out.data as Record<string, unknown>).result, ['0x00000000000000000000000000000000000000aa', '<Placeholder_Number1>', true]);
});

test('transaction_read returns a summary: no calldata, signature, raw logs; transfers decoded with placeholder amounts', () => {
  const { save } = saverFor();
  const wallet = '00000000000000000000000000000000000000bb';
  const out = redactForChat({ operation: 'transaction_read', data: {
    transaction: { hash: '0xh', from: '0x1', to: '0x2', value: 10n, input: '0xa9059cbb' + '0'.repeat(128), r: '0xr', s: '0xs', v: 27n, blockNumber: 5n, type: 'eip1559' },
    receipt: { status: 'success', blockNumber: 5n, from: '0x1', to: '0x2', logs: [{ address: '0xtoken', data: '0x' + (1000n).toString(16).padStart(64, '0'),
      topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + '0'.repeat(64), '0x' + '0'.repeat(24) + wallet] }] },
  } }, save, () => true);
  const data = out.data as Record<string, Record<string, unknown>>;
  assert.equal(data.transaction!.value, '<Placeholder_Number1>');
  assert.equal(data.transaction!.functionSelector, '0xa9059cbb');
  for (const hidden of ['input', 'r', 's', 'v']) assert.equal(hidden in data.transaction!, false);
  assert.equal('logs' in data.receipt!, false);
  assert.deepEqual(data.receipt!.tokenTransfers, [{ token: '0xtoken', from: '0x' + '0'.repeat(40), to: '0x' + wallet, amount: '<Placeholder_Number2>' }]);
});

test('event_logs: Transfer amounts become placeholders, other data is withheld', () => {
  const { save } = saverFor();
  const out = redactForChat({ operation: 'event_logs', data: { logs: [
    { address: '0xt', data: '0x' + '1'.padStart(64, '0'), topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + '0'.repeat(64), '0x' + '0'.repeat(64)] },
    { address: '0xt', data: '0x' + 'ab'.repeat(64), topics: ['0x1234'] },
  ] } }, save, () => true);
  const logs = (out.data as { logs: Record<string, unknown>[] }).logs;
  assert.equal(logs[0]!.amount, '<Placeholder_Number1>');
  assert.equal(logs[1]!.dataWords, 2);
  assert.match(String(logs[1]!.data), /withheld/);
});

test('storage_read: raw slot values and proof balances become placeholders', () => {
  const { save } = saverFor();
  const out = redactForChat({ operation: 'storage_read', data: { raw_value: '0x' + '0'.repeat(62) + '0a', proof: { address: '0xa', nonce: 1n, codeHash: '0xc', balance: '0x10', storageProof: [{ value: '0x99' }] } } }, save, () => true);
  const data = out.data as Record<string, unknown>;
  assert.equal(data.raw_value, '<Placeholder_Number1>');
  assert.deepEqual(data.proof, { address: '0xa', nonce: '1', codeHash: '0xc', balance: '<Placeholder_Number2>' });
});

test('without a chat scope (CLI) contract and transaction reads are returned raw', () => {
  const { save, saved } = saverFor();
  const raw = { operation: 'contract_read', data: { action: 'read_function', result: 7n } };
  assert.equal((redactForChat(raw, save, () => false).data as Record<string, unknown>).result, 7n);
  assert.equal(saved.length, 0);
});

// Blocked-message history is covered in chat.service.test.ts (withheld text, safe key previews).

test('telemetry events map to stored rows; other events are not telemetry', () => {
  assert.deepEqual(telemetryRow({ type: 'model_usage', component: 'planner', model: 'm', inputTokens: 3, outputTokens: 4 }),
    { type: 'model_usage', component: 'planner', data: { model: 'm', inputTokens: 3, outputTokens: 4 } });
  assert.equal(telemetryRow({ type: 'reviewing' }), null);
});

test('recordTurnEvent: telemetry is always stored, trace only when tracing, ticket titles saved', () => {
  const rows: unknown[] = []; const traces: unknown[] = []; const titles: unknown[] = [];
  const deps = {
    telemetry: { record: (_s: unknown, type: string, component: string | null, data: unknown) => { rows.push({ type, component, data }); } },
    trace: { append: (_u: string, _s: string, _t: string, d: unknown) => { traces.push(d); } },
    titles: { saveTicketTitle: (_u: string, id: string, t: string) => { titles.push([id, t]); }, setChatTitleIfEmpty: () => false },
  } as unknown as Parameters<typeof recordTurnEvent>[0];
  const scope = { userId: 'u', chatSessionId: 's', turnId: 't' };
  recordTurnEvent(deps, scope, { type: 'tool_call', component: 'builder', tool: 'read_chain', phase: 'end', callId: 'c', status: 'success' }, false);
  recordTurnEvent(deps, scope, { type: 'trace', details: { kind: 'tool', label: 'x', status: 'success' } }, false);
  recordTurnEvent(deps, scope, { type: 'trace', details: { kind: 'tool', label: 'y', status: 'success' } }, true);
  recordTurnEvent(deps, scope, { type: 'ticket_ready', ticketId: 'tk', title: 'Send ETH' }, true);
  assert.equal(rows.length, 1);
  assert.equal(traces.length, 1);
  assert.deepEqual(titles, [['tk', 'Send ETH']]);
});
