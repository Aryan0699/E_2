// probes.ts
// "Does the contract the user is about to deploy match what they asked for?" Read-only checks (eth_call) run on the
// simulator fork after the plan's last step. Registered with the simulator at startup (setIntentProbe).

import {
  decodeFunctionResult, encodeFunctionData, getAddress, keccak256, toBytes, toFunctionSelector, zeroAddress,
  type Abi, type AbiFunction, type Address, type Hex, type PublicClient,
} from 'viem';

import { deployedAddress, type ExecutionIntent } from '../domain/execution-intent.js';
import type { IntentCheck } from '../simulator/intent-probes.js';
import { TIMELOCK_ROLES } from './build.js';
import { featureById } from './catalog.js';
import { findArtifactByCreatedAddress, type ArtifactRecord } from './store.js';

const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const STRANGER = '0x000000000000000000000000000000000000dEaD' as Address;
const EXECUTOR_ROLE = keccak256(toBytes('EXECUTOR_ROLE'));

type Fn = AbiFunction;

/** Fills arguments generically: addresses -> `to`, numbers -> 1, strings/bytes empty, booleans false. */
function defaultArgs(fn: Fn, to: Address): unknown[] {
  return fn.inputs.map((input) => {
    if (input.type === 'address') return to;
    if (input.type.startsWith('uint') || input.type.startsWith('int')) return 1n;
    if (input.type === 'string') return '';
    if (input.type === 'bytes') return '0x';
    if (input.type === 'bool') return false;
    if (input.type.startsWith('bytes')) return `0x${'00'.repeat(Number(input.type.slice(5)))}`;
    return undefined;
  });
}

export function createContractProbe(lookup: (address: string) => ArtifactRecord | null = findArtifactByCreatedAddress) {
  return async function probe(intent: ExecutionIntent, client: PublicClient): Promise<IntentCheck[] | undefined> {
    const deploys = intent.steps.filter((s) => s.kind === 'contract_deploy');
    const first = deploys[0];
    if (!first) return undefined;
    const checks: IntentCheck[] = [];
    const add = (id: string, passed: boolean) => checks.push({ id, passed });

    const artifact = lookup(deployedAddress(first));
    if (!artifact || artifact.ownerAddress.toLowerCase() !== intent.account.address.toLowerCase()) {
      return [{ id: 'artifact_known', passed: false }];
    }
    // 1. What runs is exactly the stored artifact's plan (no step added, removed or changed).
    const planned = artifact.steps.map((s) => `${s.to.toLowerCase()}:${s.data.toLowerCase()}`);
    const contractSteps = intent.steps.filter((s) => s.kind === 'contract_deploy' || s.kind === 'contract_setup');
    add('plan_matches_artifact', JSON.stringify(contractSteps.map((s) => `${s.to.toLowerCase()}:${s.data.toLowerCase()}`)) === JSON.stringify(planned));
    for (const step of artifact.steps.filter((s) => s.creates)) {
      const code = await client.getCode({ address: step.creates! });
      add(`code_deployed:${step.label}`, code !== undefined && code !== '0x');
    }

    const e = artifact.expectations;
    const owner = getAddress(e.owner);
    const mainCompiled = Object.entries(artifact.contracts).find(([k]) => k.startsWith('Main.sol:') || k.startsWith('Rag.sol:'))?.[1];
    const abi = (mainCompiled?.abi ?? []) as Abi;
    const fns = abi.filter((x): x is Fn => x.type === 'function');
    const fn = (name: string) => fns.find((f) => f.name === name);

    const read = async (address: Address, f: Fn | undefined, args: unknown[] = []): Promise<unknown> => {
      if (!f) return undefined;
      const data = encodeFunctionData({ abi: [f], functionName: f.name, args });
      const { data: out } = await client.call({ to: address, data });
      return decodeFunctionResult({ abi: [f], functionName: f.name, data: out ?? '0x' });
    };
    /** Would this call succeed when sent by `from`? (eth_call, nothing is changed.) */
    const succeeds = async (address: Address, f: Fn, from: Address, args?: unknown[]): Promise<boolean> => {
      try {
        await client.call({ account: from, to: address, data: encodeFunctionData({ abi: [f], functionName: f.name, args: args ?? defaultArgs(f, from) }) });
        return true;
      } catch {
        return false;
      }
    };

    if (e.type === 'governor') return [...checks, ...(await governorChecks(client, artifact, owner))];

    const main = getAddress(e.main);
    // 2. Identity and supply.
    if (e.name !== undefined && fn('name')) add('name_matches', (await read(main, fn('name'))) === e.name);
    if (e.symbol !== undefined && fn('symbol')) add('symbol_matches', (await read(main, fn('symbol'))) === e.symbol);
    if (e.totalSupplyWei !== undefined && fn('totalSupply')) {
      add('total_supply_matches', String(await read(main, fn('totalSupply'))) === e.totalSupplyWei);
      add('supply_held_by_user', String(await read(main, fn('balanceOf'), [owner])) === e.totalSupplyWei);
    }
    if (fn('owner')) add('owner_is_user', String(await read(main, fn('owner'))).toLowerCase() === owner.toLowerCase());
    // Role-based access: the user holds DEFAULT_ADMIN_ROLE (bytes32 zero).
    if (e.featuresOn.includes('access_roles') && fn('hasRole')) {
      add('admin_role_is_user', (await read(main, fn('hasRole'), [`0x${'0'.repeat(64)}`, owner])) === true);
    }

    // 3. Requested features exist; unrequested ones do not (selector in the implementation's code).
    const code = (await client.getCode({ address: getAddress(e.implementation ?? e.main) }))?.toLowerCase() ?? '';
    const hasSelector = (signature: string) => code.includes(toFunctionSelector(signature).slice(2));
    for (const id of e.featuresOn) for (const sig of featureById.get(id)?.functions ?? []) add(`feature_present:${id}`, hasSelector(sig));
    for (const id of e.featuresOff) for (const sig of featureById.get(id)?.functions ?? []) add(`feature_absent:${id}`, !hasSelector(sig));

    // 4. Behaviour: who may mint / pause.
    const mint = fn('mint') ?? fn('safeMint');
    if (e.featuresOn.includes('mintable')) {
      add('mint_by_owner_works', mint !== undefined && await succeeds(main, mint, owner));
      add('mint_by_stranger_reverts', mint !== undefined && !(await succeeds(main, mint, STRANGER)));
    } else if (e.type !== 'custom') {
      add('not_mintable', mint === undefined);
    }
    if (e.featuresOn.includes('pausable')) {
      const pause = fn('pause')!;
      add('pause_by_owner_works', await succeeds(main, pause, owner));
      add('pause_by_stranger_reverts', !(await succeeds(main, pause, STRANGER)));
    }

    // 5. Upgradeable: proxy wiring, no re-initialization, only the owner can upgrade.
    if (e.upgradeable !== 'none' && e.implementation) {
      const slot = await client.getStorageAt({ address: main, slot: IMPLEMENTATION_SLOT });
      add('proxy_points_to_implementation', slot !== undefined && `0x${slot.slice(-40)}`.toLowerCase() === e.implementation.toLowerCase());
      const init = fn('initialize');
      add('reinitialize_reverts', init !== undefined && !(await succeeds(main, init, owner)));
      add('implementation_initialize_reverts', init !== undefined && !(await succeeds(getAddress(e.implementation), init, owner)));
      if (e.upgradeable === 'uups') {
        const upgrade = fn('upgradeToAndCall')!;
        add('upgrade_by_stranger_reverts', !(await succeeds(main, upgrade, STRANGER, [e.implementation, '0x'])));
      } else {
        const admin = await client.getStorageAt({ address: main, slot: ADMIN_SLOT });
        const proxyAdmin = admin ? getAddress(`0x${admin.slice(-40)}`) : zeroAddress;
        const ownerFn = { type: 'function', name: 'owner', inputs: [], outputs: [{ type: 'address', name: '' }], stateMutability: 'view' } as const;
        add('proxy_admin_owned_by_user', proxyAdmin !== zeroAddress
          && String(await read(proxyAdmin, ownerFn as unknown as Fn)).toLowerCase() === owner.toLowerCase());
      }
    }
    return checks;
  };
}

async function governorChecks(client: PublicClient, artifact: ArtifactRecord, owner: Address): Promise<IntentCheck[]> {
  const g = artifact.expectations.governor!;
  const governor = getAddress(artifact.expectations.main);
  const call = async (to: Address, signature: string, outputs: string, args: unknown[] = []) => {
    const name = signature.split('(')[0]!;
    const inputs = signature.slice(name.length + 1, -1).split(',').filter(Boolean).map((type) => ({ type, name: '' }));
    const f = { type: 'function', name, inputs, outputs: [{ type: outputs, name: '' }], stateMutability: 'view' } as unknown as Fn;
    const { data } = await client.call({ to, data: encodeFunctionData({ abi: [f], functionName: name, args }) });
    return decodeFunctionResult({ abi: [f], functionName: name, data: data ?? '0x' }) as unknown;
  };
  const timelock = getAddress(g.timelock);
  const hasRole = (role: Hex, who: Address) => call(timelock, 'hasRole(bytes32,address)', 'bool', [role, who]);
  return [
    { id: 'governor_token', passed: String(await call(governor, 'token()', 'address')).toLowerCase() === g.token.toLowerCase() },
    { id: 'governor_timelock', passed: String(await call(governor, 'timelock()', 'address')).toLowerCase() === g.timelock.toLowerCase() },
    { id: 'voting_delay_matches', passed: String(await call(governor, 'votingDelay()', 'uint256')) === g.votingDelay },
    { id: 'voting_period_matches', passed: String(await call(governor, 'votingPeriod()', 'uint256')) === g.votingPeriod },
    { id: 'quorum_matches', passed: String(await call(governor, 'quorumNumerator()', 'uint256')) === g.quorumPercent },
    { id: 'clock_is_timestamp', passed: String(await call(governor, 'CLOCK_MODE()', 'string')).includes('timestamp') },
    { id: 'governor_can_propose', passed: (await hasRole(TIMELOCK_ROLES.proposer, governor)) === true },
    { id: 'governor_can_cancel', passed: (await hasRole(TIMELOCK_ROLES.canceller, governor)) === true },
    { id: 'anyone_can_execute', passed: (await hasRole(EXECUTOR_ROLE, zeroAddress)) === true },
    { id: 'user_is_not_timelock_admin', passed: (await hasRole(TIMELOCK_ROLES.admin, owner)) === false },
    { id: 'timelock_self_administered', passed: (await hasRole(TIMELOCK_ROLES.admin, timelock)) === true },
    { id: 'token_supply_matches', passed: String(await call(getAddress(g.token), 'totalSupply()', 'uint256')) === artifact.expectations.totalSupplyWei },
  ];
}
