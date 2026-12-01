// Routing: no server-side default. Custom stays custom; a standard spec with any leftover goes to RAG.
// Failed security checks are explained in plain language (no ids).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decideRoute } from '../../../src/contracts/route.js';
import { mapSpec } from '../../../src/contracts/spec.js';
import { explainFindings } from '../../../src/contracts/intent.js';

const spec = (extra: { text: string; quote: string }[]) => mapSpec({
  contract_type: 'erc20', name: 'T', symbol: 'T', upgradeable: 'none', features: [], params: [], extra_requirements: extra, description: 'd',
} as never);

test('custom tool is never rerouted to OpenZeppelin', () => {
  assert.equal(decideRoute({ mode: 'llm_judge', tool: 'custom', mapped: null }).route, 'rag');
});
test('standard spec with extra requirements is sent to RAG by the schema check', () => {
  const d = decideRoute({ mode: 'llm_judge', tool: 'standard', mapped: spec([{ text: '2% tax', quote: '2% tax' }]) });
  assert.equal(d.route, 'rag');
});
test('failed checks explain expected / actual / threat, deduplicated, High first', () => {
  const out = explainFindings([
    { tool: 'slither', id: 'timestamp', impact: 'Medium', detail: '' },
    { tool: 'slither', id: 'reentrancy-eth', impact: 'High', detail: '' },
    { tool: 'static', id: 'reentrancy_guard', impact: 'High', detail: '' },
    { tool: 'bytecode', id: 'create_opcode', impact: 'Info', detail: '' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0]!.impact, 'High');
  assert.match(out[0]!.whyThreat, /drain/);
  assert.ok(out.every((c) => c.expected && c.actual && c.whatItChecks));
});
