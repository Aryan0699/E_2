// Deterministic tests of the spec mapping, the intent checks and the routing decision for BOTH experiments.
// The LLM is a scripted fake, so these measure the code's decisions, not a model's.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decideRoute } from '../../../src/contracts/route.js';
import { ContractSpecSchema, mapSpec, type ContractSpec } from '../../../src/contracts/spec.js';

const spec = (s: Record<string, unknown>): ContractSpec => ContractSpecSchema.parse({ name: 'Coin', symbol: 'CN', description: 'd', ...s });
// Mapping runs on the resolved spec (real values); quotes keep the user's placeholders.
const supply = { id: 'initial_supply', value: '1000', quote: '<Number1> tokens' };

// --- mapping ------------------------------------------------------------------------------------------------

test('mapping: a plain standard request has no leftovers and maps every option explicitly', () => {
  const m = mapSpec(spec({ contract_type: 'erc20', features: [{ id: 'burnable', quote: 'q' }], params: [{ id: 'initial_supply', value: '1000', quote: 'q' }] }));
  assert.deepEqual(m.leftovers, []);
  assert.equal(m.wizardOptions?.['permit'], false);
  assert.equal(m.wizardOptions?.['burnable'], true);
  assert.equal(m.wizardOptions?.['premint'], '1000');
});

test('mapping: unknown features, features of another type, and extra requirements all become leftovers', () => {
  const m = mapSpec(spec({
    contract_type: 'erc20',
    features: [{ id: 'transfer_tax', quote: '2% tax' }, { id: 'enumerable', quote: 'list all' }],
    params: [supply, { id: 'max_per_wallet', value: '100', quote: 'max 100 per wallet' }],
    extra_requirements: [{ text: 'vesting for team', quote: 'team tokens vest' }],
  }));
  assert.deepEqual(m.leftovers.map((l) => l.reason).sort(), ['extra_requirement', 'feature_not_for_type', 'unknown_feature', 'unknown_param']);
});

test('mapping: bad values are errors for the LLM to fix, never routed', () => {
  const m = mapSpec(spec({ contract_type: 'governor', params: [{ id: 'quorum_percent', value: '400', quote: 'q' }, { id: 'voting_period', value: 'soon', quote: 'q' }] }));
  assert.ok(m.errors.some((e) => e.includes('quorum_percent')) && m.errors.some((e) => e.includes('voting_period')));
  assert.equal(m.wizardOptions, null);
});

test('mapping: an address or unresolved placeholder in the name is refused', () => {
  assert.ok(mapSpec(spec({ contract_type: 'erc20', name: '0xAbCdEf1234 Coin', params: [supply] })).errors.length > 0);
  assert.ok(mapSpec(spec({ contract_type: 'erc20', name: '<Contact_name1> Coin', params: [supply] })).errors.length > 0);
});

test('mapping: missing required information produces ONE clarification question', () => {
  assert.match(mapSpec(spec({ contract_type: 'erc20' })).clarification ?? '', /How many tokens/);
  assert.match(mapSpec(spec({ contract_type: 'governor', params: [supply] })).clarification ?? '', /voting delay/);
  assert.match(mapSpec(spec({ contract_type: 'erc20', symbol: undefined, params: [supply] })).clarification ?? '', /symbol/);
  assert.equal(mapSpec(spec({ contract_type: 'erc20', features: [{ id: 'mintable', quote: 'q' }] })).clarification, null, 'mintable needs no initial supply');
});

// --- routing decisions ------------------------------------------------------------------------------------------

test('standard tool + nothing left over -> OpenZeppelin', () => {
  const d = decideRoute({ mode: 'llm_judge', tool: 'standard', mapped: mapSpec(spec({ contract_type: 'erc20', params: [supply] })) });
  assert.equal(d.route, 'openzeppelin');
});

test('standard tool + an extra requirement -> RAG', () => {
  const withExtra = mapSpec(spec({ contract_type: 'erc20', params: [supply], extra_requirements: [{ text: 'tax', quote: 'tax' }] }));
  assert.equal(decideRoute({ mode: 'llm_judge', tool: 'standard', mapped: withExtra }).route, 'rag');
});

test('llm_judge: the LLM chose standard but zod found extra fields -> overridden to RAG and recorded', () => {
  const mapped = mapSpec(spec({ contract_type: 'erc20', params: [supply], features: [{ id: 'transfer_tax', quote: 'tax' }] }));
  const d = decideRoute({ mode: 'llm_judge', tool: 'standard', mapped });
  assert.equal(d.route, 'rag');
  assert.ok(d.route === 'rag' && d.overridden && d.notes.includes('zod_found_extra_fields'));
});

test('llm_judge: the custom tool always goes to RAG', () => {
  assert.equal(decideRoute({ mode: 'llm_judge', tool: 'custom', mapped: null }).route, 'rag');
});
