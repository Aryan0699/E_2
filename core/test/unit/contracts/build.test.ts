import assert from 'node:assert/strict';
import { test } from 'node:test';

import { getContractAddress, type Hex } from 'viem';

import { FEATURES } from '../../../src/contracts/catalog.js';
import { buildWizardArtifact, durationSeconds, wizardSource } from '../../../src/contracts/build.js';
import { assertPinnedToolchain } from '../../../src/contracts/compile.js';
import { ContractSpecSchema, mapSpec } from '../../../src/contracts/spec.js';
import { CREATE2_FACTORY_ADDRESS } from '../../../src/domain/execution-intent.js';

const OWNER = '0x1111111111111111111111111111111111111111';

function build(spec: Record<string, unknown>) {
  const mapped = mapSpec(ContractSpecSchema.parse({ description: 'test', ...spec }));
  assert.deepEqual(mapped.errors, []);
  assert.equal(mapped.clarification, null);
  return buildWizardArtifact({ mapped, chainId: 11155111, owner: OWNER, artifactId: 'artifact-1' });
}

function functionNames(abi: readonly Record<string, unknown>[]): string[] {
  return abi.filter((e) => e['type'] === 'function').map((e) => String(e['name']));
}

/** The CREATE2 address must follow from the step's own data (what the simulator and wallet see). */
function assertCreatesMatchesData(step: { data: Hex; creates?: string }) {
  const expected = getContractAddress({
    opcode: 'CREATE2', from: CREATE2_FACTORY_ADDRESS, salt: `0x${step.data.slice(2, 66)}`, bytecode: `0x${step.data.slice(66)}`,
  });
  assert.equal(step.creates?.toLowerCase(), expected.toLowerCase());
}

test('the installed toolchain is the pinned one', () => {
  assertPinnedToolchain();
});

test('ERC20: Wizard defaults are overridden (no permit unless asked) and requested features exist', () => {
  const artifact = build({
    contract_type: 'erc20', name: 'Shreya Coin', symbol: 'SHC',
    features: [{ id: 'mintable', quote: 'q' }, { id: 'burnable', quote: 'q' }],
    params: [{ id: 'initial_supply', value: '1,000,000', quote: 'q' }],
  });
  const source = artifact.sources['Main.sol']!;
  assert.match(source, /contract ShreyaCoin/);
  assert.doesNotMatch(source, /ERC20Permit/, 'permit is off unless requested');
  const names = functionNames(Object.values(artifact.contracts)[0]!.abi);
  assert.ok(names.includes('mint') && names.includes('burn'));
  assert.ok(!names.includes('pause'));
  assert.equal(artifact.steps.length, 1);
  assertCreatesMatchesData(artifact.steps[0]!);
  assert.equal(artifact.expectations.totalSupplyWei, (1_000_000n * 10n ** 18n).toString());
  assert.ok(artifact.expectations.featuresOff.includes('pausable'));
});

test('UUPS: implementation then ERC1967 proxy that initializes atomically', () => {
  const artifact = build({
    contract_type: 'erc20', name: 'Up Coin', symbol: 'UPC', upgradeable: 'uups',
    params: [{ id: 'initial_supply', value: '5', quote: 'q' }],
  });
  assert.deepEqual(artifact.steps.map((s) => s.label), ['implementation', 'proxy']);
  artifact.steps.forEach(assertCreatesMatchesData);
  assert.match(artifact.sources['Main.sol']!, /_authorizeUpgrade/);
  // The proxy's constructor args embed the implementation address and the initialize call.
  const proxyData = artifact.steps[1]!.data.toLowerCase();
  assert.ok(proxyData.includes(artifact.steps[0]!.creates!.slice(2).toLowerCase()));
  assert.equal(artifact.expectations.main, artifact.steps[1]!.creates);
  assert.equal(artifact.expectations.implementation, artifact.steps[0]!.creates);
});

test('transparent: TransparentUpgradeableProxy owned by the user', () => {
  const artifact = build({
    contract_type: 'erc721', name: 'Art Club', symbol: 'ART', upgradeable: 'transparent',
    features: [{ id: 'mintable', quote: 'q' }, { id: 'auto_increment_ids', quote: 'q' }],
  });
  assert.deepEqual(artifact.steps.map((s) => s.label), ['implementation', 'proxy']);
  assert.ok(artifact.steps[1]!.data.toLowerCase().includes(OWNER.slice(2)));
});

test('every catalog feature compiles and exposes the functions the simulator probes for', () => {
  const byType: Record<string, Record<string, unknown>> = {
    erc20: { contract_type: 'erc20', name: 'All Twenty', symbol: 'ATW', params: [{ id: 'initial_supply', value: '1', quote: 'q' }] },
    erc721: { contract_type: 'erc721', name: 'All Nft', symbol: 'ANF' },
    erc1155: { contract_type: 'erc1155', name: 'All Multi', params: [{ id: 'uri', value: 'ipfs://cid/{id}.json', quote: 'q' }] },
  };
  for (const [type, spec] of Object.entries(byType)) {
    const features = FEATURES.filter((f) => f.types.includes(type as never));
    const artifact = build({ ...spec, features: features.map((f) => ({ id: f.id, quote: 'q' })) });
    const names = functionNames(Object.values(artifact.contracts)[0]!.abi);
    for (const feature of features) {
      for (const signature of feature.functions) assert.ok(names.includes(signature.split('(')[0]!), `${type} ${feature.id}: ${signature}`);
    }
  }
});

test('allowlist / freeze requests are not Wizard features any more: they become leftovers (RAG)', () => {
  const mapped = mapSpec(ContractSpecSchema.parse({
    contract_type: 'erc20', name: 'Club', symbol: 'CLB', description: 'd',
    features: [{ id: 'allowlist', quote: 'only approved wallets' }],
    params: [{ id: 'initial_supply', value: '1', quote: 'q' }],
  }));
  assert.deepEqual(mapped.leftovers.map((l) => l.reason), ['unknown_feature']);
});

test('governor package: token, timelock, governor, then the timelock is handed to the governor', () => {
  const artifact = build({
    contract_type: 'governor', name: 'My DAO', symbol: 'MDAO',
    params: [
      { id: 'initial_supply', value: '1000', quote: 'q' }, { id: 'voting_delay', value: '1 day', quote: 'q' },
      { id: 'voting_period', value: '1 week', quote: 'q' }, { id: 'quorum_percent', value: '4', quote: 'q' },
    ],
  });
  assert.deepEqual(artifact.steps.map((s) => s.label), ['token', 'timelock', 'governor', 'grant_proposer', 'grant_canceller', 'renounce_admin']);
  const timelock = artifact.steps[1]!.creates!;
  for (const setup of artifact.steps.slice(3)) assert.equal(setup.to, timelock);
  assert.match(artifact.sources['Governor.sol']!, /GovernorTimelockControl/);
  assert.match(artifact.sources['Token.sol']!, /CLOCK_MODE|clock\(\)/, 'votes token uses the timestamp clock');
  assert.equal(artifact.expectations.governor?.votingPeriod, durationSeconds('1 week').toString());
});

test('salts differ per artifact, so a rebuilt contract never collides with an earlier deploy', () => {
  const spec = { contract_type: 'erc20', name: 'Same', symbol: 'SAME', params: [{ id: 'initial_supply', value: '1', quote: 'q' }] };
  const mapped = mapSpec(ContractSpecSchema.parse({ description: 'd', ...spec }));
  const a = buildWizardArtifact({ mapped, chainId: 11155111, owner: OWNER, artifactId: 'a' });
  const b = buildWizardArtifact({ mapped, chainId: 11155111, owner: OWNER, artifactId: 'b' });
  assert.notEqual(a.steps[0]!.creates, b.steps[0]!.creates);
});

test('a name with code-like text cannot inject Solidity', () => {
  const mapped = mapSpec(ContractSpecSchema.parse({ contract_type: 'erc20', name: 'x"; } contract Evil {', symbol: 'E', description: 'd' }));
  assert.ok(mapped.errors.length > 0);
  assert.doesNotThrow(() => wizardSource('erc20', { name: 'Fine Name', symbol: 'F' }));
});

test('unsupported chain is refused', () => {
  const mapped = mapSpec(ContractSpecSchema.parse({ contract_type: 'erc20', name: 'A', symbol: 'A', params: [{ id: 'initial_supply', value: '1', quote: 'q' }], description: 'd' }));
  assert.throws(() => buildWizardArtifact({ mapped, chainId: 999_999, owner: OWNER, artifactId: 'x' }), /not supported/);
});
