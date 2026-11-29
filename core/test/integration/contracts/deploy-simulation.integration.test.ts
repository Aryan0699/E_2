// End to end on a real local chain: build each standard -> the real EOA simulator runs the CREATE2 plan ->
// the contract probe checks the deployed contracts match the request. Run with:
//   RUN_SIMULATOR_E2E=1 SIMULATOR_ANVIL_BIN=<path to anvil> node --import tsx --test test/integration/contracts/*.test.ts
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import type { Address } from 'viem';

import { buildWizardArtifact, type BuiltArtifact } from '../../../src/contracts/build.js';
import { createContractProbe } from '../../../src/contracts/probes.js';
import { ContractSpecSchema, mapSpec } from '../../../src/contracts/spec.js';
import type { ArtifactRecord } from '../../../src/contracts/store.js';
import type { ExecutionIntent } from '../../../src/domain/execution-intent.js';
import { createEoaSimulatorFromViem, createSimulatorViemClients, setIntentProbe } from '../../../src/simulator/index.js';
import { RUN_SIMULATOR_E2E, startSourceChain, type SourceChain } from '../simulator/anvil.helpers.js';

const OWNER = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266' as Address; // anvil account 0 (funded)
const skip = !RUN_SIMULATOR_E2E && 'set RUN_SIMULATOR_E2E=1 to run against a local anvil';

let chain: SourceChain;
const artifacts = new Map<string, ArtifactRecord>();

before(async () => {
  if (skip) return;
  chain = await startSourceChain();
  // The probe looks artifacts up by created address; tests keep them in memory instead of the database.
  setIntentProbe(createContractProbe((address) => artifacts.get(address.toLowerCase()) ?? null));
});
after(async () => {
  setIntentProbe(undefined);
  await chain?.stop();
});

function record(id: string, built: BuiltArtifact, overrides: Partial<ArtifactRecord['expectations']> = {}): ArtifactRecord {
  const rec: ArtifactRecord = {
    id, userId: 'u', sessionId: 's', chainId: 31337, ownerAddress: OWNER, origin: 'openzeppelin', contractType: built.expectations.type,
    spec: {}, sources: { ...built.sources }, contracts: { ...built.contracts }, steps: built.steps,
    expectations: { ...built.expectations, ...overrides }, reports: {}, createdAt: Date.now(),
  };
  artifacts.set(built.steps[0]!.creates!.toLowerCase(), rec);
  return rec;
}

function buildSpec(id: string, spec: Record<string, unknown>) {
  const mapped = mapSpec(ContractSpecSchema.parse({ description: 'test', ...spec }));
  assert.deepEqual(mapped.errors, []);
  return buildWizardArtifact({ mapped, chainId: 31337, owner: OWNER, artifactId: id });
}

async function simulate(built: BuiltArtifact) {
  const intent: ExecutionIntent = {
    version: '1', requestId: `req-${Math.random().toString(16).slice(2)}`, chainId: 31337,
    account: { type: 'eoa', address: OWNER },
    steps: built.steps.map((s) => ({ kind: s.kind, to: s.to, value: '0', data: s.data })) as ExecutionIntent['steps'],
  };
  const clients = createSimulatorViemClients({ rpcUrl: chain.rpcUrl, timeoutMs: 30_000, retryCount: 0 });
  return createEoaSimulatorFromViem(clients).simulate(intent);
}

function assertAllPassed(report: Awaited<ReturnType<typeof simulate>>) {
  const failedChecks = (report.intentChecks ?? []).filter((c) => !c.passed).map((c) => c.id);
  assert.deepEqual(failedChecks, [], `failed intent checks: ${failedChecks.join(', ')}`);
  assert.ok((report.intentChecks ?? []).length > 3, 'probes ran');
  assert.equal(report.outcome.allSucceeded, true);
  assert.ok(report.notices.includes('contract_created'));
  assert.ok(!report.notices.includes('unexpected_token'), 'a token the intent created is not "unexpected"');
}

const ERC20 = {
  contract_type: 'erc20', name: 'Shreya Coin', symbol: 'SHC',
  features: [{ id: 'mintable', quote: 'q' }, { id: 'burnable', quote: 'q' }],
  params: [{ id: 'initial_supply', value: '1000000', quote: 'q' }],
};

test('ERC20 deploys and matches the request (supply to the user, owner, mint rights, no extra features)', { skip }, async () => {
  const built = buildSpec('erc20', ERC20);
  record('erc20', built);
  const report = await simulate(built);
  assertAllPassed(report);
  assert.ok(report.notices.includes('created_token'));
  const ids = report.intentChecks!.map((c) => c.id);
  for (const id of ['plan_matches_artifact', 'name_matches', 'total_supply_matches', 'supply_held_by_user', 'owner_is_user', 'mint_by_stranger_reverts', 'feature_absent:pausable']) {
    assert.ok(ids.includes(id), id);
  }
});

test('UUPS proxy: points at the implementation, cannot be re-initialized, only the owner can upgrade', { skip }, async () => {
  const built = buildSpec('uups', { ...ERC20, name: 'Up Coin', symbol: 'UPC', upgradeable: 'uups', features: [{ id: 'pausable', quote: 'q' }] });
  record('uups', built);
  const report = await simulate(built);
  assertAllPassed(report);
  for (const id of ['proxy_points_to_implementation', 'reinitialize_reverts', 'implementation_initialize_reverts', 'upgrade_by_stranger_reverts', 'pause_by_stranger_reverts']) {
    assert.ok(report.intentChecks!.some((c) => c.id === id && c.passed), id);
  }
});

test('transparent proxy: ProxyAdmin owned by the user', { skip }, async () => {
  const built = buildSpec('transparent', { contract_type: 'erc721', name: 'Art Club', symbol: 'ART', upgradeable: 'transparent', features: [{ id: 'mintable', quote: 'q' }, { id: 'auto_increment_ids', quote: 'q' }] });
  record('transparent', built);
  const report = await simulate(built);
  assertAllPassed(report);
  assert.ok(report.intentChecks!.some((c) => c.id === 'proxy_admin_owned_by_user' && c.passed));
});

test('Governor DAO: timelock handed to the governor, user keeps no admin power, parameters match', { skip }, async () => {
  const built = buildSpec('governor', {
    contract_type: 'governor', name: 'My DAO', symbol: 'MDAO',
    params: [
      { id: 'initial_supply', value: '1000', quote: 'q' }, { id: 'voting_delay', value: '1 day', quote: 'q' },
      { id: 'voting_period', value: '1 week', quote: 'q' }, { id: 'quorum_percent', value: '4', quote: 'q' },
    ],
  });
  record('governor', built);
  const report = await simulate(built);
  assertAllPassed(report);
  for (const id of ['governor_can_propose', 'user_is_not_timelock_admin', 'timelock_self_administered', 'voting_period_matches', 'clock_is_timestamp']) {
    assert.ok(report.intentChecks!.some((c) => c.id === id && c.passed), id);
  }
});

test('a contract that does NOT match the request fails the simulation (wrong supply, missing feature)', { skip }, async () => {
  const built = buildSpec('mismatch', { ...ERC20, name: 'Mismatch', symbol: 'MIS' });
  record('mismatch', built, { totalSupplyWei: '1', featuresOn: ['mintable', 'burnable', 'pausable'], featuresOff: [] });
  const report = await simulate(built);
  assert.equal(report.outcome.allSucceeded, false);
  assert.ok(report.notices.includes('intent_check_failed'));
  const failed = report.intentChecks!.filter((c) => !c.passed).map((c) => c.id);
  assert.ok(failed.includes('total_supply_matches') && failed.includes('feature_present:pausable'), failed.join(','));
});

test('a deploy whose code is not a stored artifact fails (unknown contract)', { skip }, async () => {
  const built = buildSpec('unknown', { ...ERC20, name: 'Unknown', symbol: 'UNK' });
  const report = await simulate(built); // never recorded
  assert.equal(report.outcome.allSucceeded, false);
  assert.deepEqual(report.intentChecks, [{ id: 'artifact_known', passed: false }]);
});

test('deploying the same artifact twice fails the second time (CREATE2 address already taken)', { skip }, async () => {
  const built = buildSpec('twice', { ...ERC20, name: 'Twice', symbol: 'TWC' });
  record('twice', built);
  // Really deploy it once (outside a snapshot), then simulate the same plan.
  const clients = createSimulatorViemClients({ rpcUrl: chain.rpcUrl, timeoutMs: 30_000, retryCount: 0 });
  await clients.testClient.impersonateAccount({ address: OWNER });
  const hash = await clients.walletClient.sendTransaction({ account: OWNER, chain: null, to: built.steps[0]!.to, data: built.steps[0]!.data });
  await clients.publicClient.waitForTransactionReceipt({ hash });
  const report = await simulate(built);
  assert.equal(report.outcome.allSucceeded, false);
  assert.equal(report.steps[0]!.reasonCode, 'contract_call_failed');
});
