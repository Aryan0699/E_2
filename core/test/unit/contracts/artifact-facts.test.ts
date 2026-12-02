import assert from 'node:assert/strict';
import { test } from 'node:test';

import { builtContractFacts } from '../../../src/contracts/artifact_facts.js';
import { buildWizardArtifact } from '../../../src/contracts/build.js';
import { ContractSpecSchema, mapSpec } from '../../../src/contracts/spec.js';
import type { ArtifactRecord } from '../../../src/contracts/store.js';

const OWNER = '0x1111111111111111111111111111111111111111';

/** An artifact exactly as the pipeline stores one, for a spec built through the Wizard path. */
function factsFor(spec: Record<string, unknown>): string {
  const mapped = mapSpec(ContractSpecSchema.parse({ description: 'test', ...spec }));
  assert.deepEqual(mapped.errors, []);
  const built = buildWizardArtifact({ mapped, chainId: 11155111, owner: OWNER, artifactId: 'artifact-1' });
  const record: ArtifactRecord = {
    id: 'artifact-1', userId: 'u1', sessionId: 's1', chainId: 11155111, ownerAddress: OWNER,
    origin: 'openzeppelin', contractType: mapped.type, spec, sources: { ...built.sources },
    contracts: { ...built.contracts }, steps: built.steps, expectations: built.expectations,
    reports: {}, createdAt: Date.now(),
  };
  const facts = builtContractFacts(record);
  assert.ok(facts, 'a built artifact always has facts');
  return facts;
}

test('a UUPS role-based token names every initializer role and who holds it', () => {
  const facts = factsFor({
    contract_type: 'erc20', name: 'Role Coin', symbol: 'RLC', upgradeable: 'uups',
    features: [{ id: 'access_roles', quote: 'roles' }, { id: 'pausable', quote: 'pausable' }, { id: 'mintable', quote: 'mintable' }],
    params: [{ id: 'initial_supply', value: '1000', quote: '1000' }],
  });
  // The question that used to fail: "initialize(defaultAdmin, pauser, upgrader) — whose addresses are these?"
  for (const role of ['defaultAdmin', 'pauser', 'upgrader']) {
    assert.match(facts, new RegExp(`${role} = <ConnectedWallet>`), `${role} must be answered from the facts`);
  }
  assert.match(facts, /initialize\(\.\.\.\)/);
  assert.match(facts, /yes, UUPS proxy/);
  assert.match(facts, /is the implementation \(logic\) contract/);
  // The owner's real address is never written out: the agent only ever sees the wallet placeholder.
  assert.doesNotMatch(facts, new RegExp(OWNER, 'i'));
});

test('a plain contract reports its constructor owner, features and interaction address', () => {
  const facts = factsFor({
    contract_type: 'erc20', name: 'Plain Coin', symbol: 'PLN',
    features: [{ id: 'mintable', quote: 'mintable' }],
    params: [{ id: 'initial_supply', value: '5', quote: '5' }],
  });
  assert.match(facts, /Upgradeable: no \(not upgradeable\)/);
  assert.match(facts, /initialOwner = <ConnectedWallet>/);
  assert.match(facts, /Features switched ON: mintable/);
  assert.match(facts, /Features explicitly switched OFF \(the contract cannot do these\): /);
  assert.match(facts, /The address users interact with is 0x[0-9a-fA-F]{40}\./);
});

test('a governor package links the token and timelock instead of the wallet', () => {
  const facts = factsFor({
    contract_type: 'governor', name: 'My DAO', symbol: 'DAO',
    params: [
      { id: 'initial_supply', value: '1000', quote: '1000' },
      { id: 'voting_delay', value: '1 day', quote: '1 day' },
      { id: 'voting_period', value: '1 week', quote: '1 week' },
      { id: 'quorum_percent', value: '4', quote: '4%' },
      { id: 'timelock_delay', value: '2 days', quote: '2 days' },
    ],
  });
  assert.match(facts, /token = the voting token deployed in this same plan \(0x[0-9a-fA-F]{40}\)/);
  assert.match(facts, /timelock = the TimelockController deployed in this same plan \(0x[0-9a-fA-F]{40}\)/);
  assert.match(facts, /voting delay 86400 seconds, voting period 604800 seconds, quorum 4%/);
});
