// build.ts
// Wizard path: spec -> Wizard source -> compile -> CREATE2 deploy plan + expectations for the simulator probes.
// Every standard goes through here: plain, UUPS, transparent, and the Governor package (token + timelock + governor).

import { createRequire } from 'node:module';

import {
  encodeAbiParameters, encodeDeployData, encodeFunctionData, getContractAddress, keccak256, parseUnits, zeroAddress,
  type Abi, type Address, type Hex,
} from 'viem';

import { CREATE2_FACTORY_ADDRESS } from '../domain/execution-intent.js';
import { featureById, type ContractType, type WizardOptions } from './catalog.js';
import { compile, HELPERS_SOURCE, type CompiledContract } from './compile.js';
import type { MappedSpec } from './spec.js';

const require = createRequire(import.meta.url);
type WizardApi = { print(o: WizardOptions): string; defaults: Record<string, unknown> };
const wizard = require('@openzeppelin/wizard') as Record<string, WizardApi>;
const WIZARD_KIND: Record<ContractType, string> = {
  erc20: 'erc20', erc721: 'erc721', erc1155: 'erc1155', governor: 'governor', generic: 'custom',
};

/** EVM target per chain. Compiling for an older EVM than the chain runs keeps bytecode valid everywhere listed. */
export const CHAINS: Readonly<Record<number, { readonly name: string; readonly evmVersion: string; readonly testnet: boolean }>> = {
  1: { name: 'ethereum', evmVersion: 'cancun', testnet: false },
  10: { name: 'optimism', evmVersion: 'cancun', testnet: false },
  8453: { name: 'base', evmVersion: 'cancun', testnet: false },
  42161: { name: 'arbitrum', evmVersion: 'cancun', testnet: false },
  11155111: { name: 'sepolia', evmVersion: 'cancun', testnet: true },
  84532: { name: 'base-sepolia', evmVersion: 'cancun', testnet: true },
  17000: { name: 'holesky', evmVersion: 'cancun', testnet: true },
  31337: { name: 'anvil', evmVersion: 'cancun', testnet: true },
};

export function chainProfile(chainId: number) {
  const chain = CHAINS[chainId];
  if (!chain) throw new BuildError('UNSUPPORTED_CHAIN', `Contract deployment is not supported on chain ${chainId}.`);
  return chain;
}

export class BuildError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'BuildError';
  }
}

const SOLIDITY_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Why a generated source cannot compile because of its contract name, or null when the name is fine.
 *
 * The Wizard turns `name` into a Solidity identifier, and two results never compile:
 *   - nothing usable is left ("123" -> `contract  is ERC20 {`, a ParserError);
 *   - it equals a base the same file imports ("governor" -> `contract Governor is Governor, ...`, a DeclarationError).
 *
 * This reads the generated source rather than a fixed list of names, so a name is refused only when it really does
 * collide with a base THIS contract's options pull in: "Ownable" is a valid ERC-20 name while access control is off,
 * and is refused once a feature turns Ownable on. The reason never quotes the name, which may be a resolved
 * placeholder (the user's own words) that must not travel back to the model.
 */
export function nameProblem(source: string): string | null {
  const imported = new Set<string>();
  for (const match of source.matchAll(/^import\s*\{([^}]*)\}/gm)) {
    for (const id of match[1]!.split(',')) imported.add(id.trim());
  }
  for (const line of source.split('\n')) {
    if (!line.startsWith('contract ')) continue;
    const declared = line.slice('contract '.length).split(/[\s{]/)[0] ?? '';
    if (!SOLIDITY_IDENTIFIER.test(declared)) {
      return 'name leaves no usable contract name: it must start with a letter and contain letters or digits.';
    }
    if (imported.has(declared)) {
      return 'name is the same as an OpenZeppelin base contract this contract is built on (such as ERC20, Ownable or ' +
        'Governor), which cannot compile. Ask the user for a different name.';
    }
  }
  return null;
}

/** Wizard source for one contract type; only options the Wizard knows for that type are passed. */
export function wizardSource(type: ContractType, options: WizardOptions): string {
  const api = wizard[WIZARD_KIND[type]];
  if (!api) throw new BuildError('WIZARD_UNAVAILABLE', `No Wizard generator for ${type}.`);
  const known = Object.fromEntries(Object.entries(options).filter(([key]) => key in api.defaults));
  const source = api.print(known);
  const problem = nameProblem(source);
  if (problem) throw new BuildError('NAME_UNUSABLE', problem);
  return source;
}

/** A contract the plan deploys. `args` names who fills each constructor/initializer address. */
export interface PlanContract {
  readonly label: string;
  readonly compiled: CompiledContract;
  readonly constructorArgs: readonly unknown[];
}

export interface PlannedStep {
  readonly label: string;
  readonly kind: 'contract_deploy' | 'contract_setup';
  readonly to: Address;
  readonly data: Hex;
  /** contract_deploy only. */
  readonly creates?: Address;
}

/** What the simulator checks on the fork after the plan ran (does the contract match the request?). */
export interface Expectations {
  readonly type: ContractType | 'custom';
  readonly owner: Address;
  /** The address users interact with (the proxy for upgradeable contracts, the governor for a DAO). */
  readonly main: Address;
  readonly implementation?: Address;
  readonly upgradeable: 'none' | 'uups' | 'transparent';
  readonly name?: string;
  readonly symbol?: string;
  readonly totalSupplyWei?: string;
  readonly featuresOn: readonly string[];
  readonly featuresOff: readonly string[];
  readonly governor?: { readonly token: Address; readonly timelock: Address; readonly votingDelay: string; readonly votingPeriod: string; readonly quorumPercent: string };
}

export interface BuiltArtifact {
  readonly sources: Readonly<Record<string, string>>;
  readonly contracts: Readonly<Record<string, CompiledContract>>;
  readonly steps: readonly PlannedStep[];
  readonly expectations: Expectations;
}

const DURATION_SECONDS: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86_400, week: 604_800, month: 2_592_000, year: 31_536_000 };
export function durationSeconds(value: string): bigint {
  const [n, unit] = value.split(' ');
  return BigInt(Number(n) * (DURATION_SECONDS[(unit ?? '').replace(/s$/, '')] ?? NaN));
}

export function saltFor(owner: Address, artifactId: string, label: string): Hex {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'string' }, { type: 'string' }], [owner, artifactId, label]));
}

function deployStep(label: string, contract: CompiledContract, args: readonly unknown[], owner: Address, artifactId: string): PlannedStep {
  const initCode = encodeDeployData({ abi: contract.abi as Abi, bytecode: contract.bytecode, args: args as unknown[] });
  const salt = saltFor(owner, artifactId, label);
  return {
    label,
    kind: 'contract_deploy',
    to: CREATE2_FACTORY_ADDRESS as Address,
    data: `${salt}${initCode.slice(2)}` as Hex,
    creates: getContractAddress({ opcode: 'CREATE2', from: CREATE2_FACTORY_ADDRESS as Address, salt, bytecode: initCode }),
  };
}

/** Fills every address input: by name for linked contracts, otherwise the owner. Non-address inputs are refused. */
function addressArgs(inputs: readonly { name?: string; type: string }[], owner: Address, links: Readonly<Record<string, Address>> = {}): Address[] {
  return inputs.map((input) => {
    if (input.type !== 'address') throw new BuildError('UNSUPPORTED_CONSTRUCTOR', `Unsupported constructor input ${input.name ?? ''}: ${input.type}`);
    const name = (input.name ?? '').replace(/^_/, '').toLowerCase();
    return links[name] ?? owner;
  });
}

function abiEntry(contract: CompiledContract, type: string, name?: string) {
  return (contract.abi as { type: string; name?: string; inputs?: { name?: string; type: string }[] }[])
    .find((e) => e.type === type && (name === undefined || e.name === name));
}

function only(contracts: Record<string, CompiledContract>, file: string): CompiledContract {
  const entry = Object.entries(contracts).find(([key]) => key.startsWith(`${file}:`));
  if (!entry) throw new BuildError('COMPILE_FAILED', `No deployable contract in ${file}.`);
  return entry[1];
}

function expectedFeatures(type: ContractType, on: readonly string[]) {
  const all = [...featureById.values()].filter((f) => f.types.includes(type)).map((f) => f.id);
  return { featuresOn: on, featuresOff: all.filter((id) => !on.includes(id)) };
}

/** Builds every contract and the ordered steps for the user's wallet. */
export function buildWizardArtifact(input: {
  readonly mapped: MappedSpec;
  readonly chainId: number;
  readonly owner: Address;
  readonly artifactId: string;
}): BuiltArtifact {
  const { mapped, owner, artifactId } = input;
  if (mapped.type === 'custom' || !mapped.wizardOptions) throw new BuildError('NOT_STANDARD', 'This spec is not a standard contract.');
  const { evmVersion } = chainProfile(input.chainId);
  const type = mapped.type;
  const options = mapped.wizardOptions;
  const supplyWei = mapped.params['initial_supply'] ? parseUnits(mapped.params['initial_supply'], 18).toString() : '0';

  if (type === 'governor') return buildGovernor(mapped, evmVersion, owner, artifactId, supplyWei);

  const sources: Record<string, string> = { 'Main.sol': wizardSource(type, options) };
  if (mapped.upgradeable !== 'none') sources['Helpers.sol'] = HELPERS_SOURCE;
  const contracts = compile(sources, evmVersion, mapped.upgradeable === 'none' ? [] : ['ERC1967Proxy', 'TransparentUpgradeableProxy']);
  const main = only(contracts, 'Main.sol');
  const base = {
    type, owner, upgradeable: mapped.upgradeable,
    name: String(options['name']), ...(options['symbol'] ? { symbol: String(options['symbol']) } : {}),
    ...(type === 'erc20' ? { totalSupplyWei: supplyWei } : {}),
    ...expectedFeatures(type, mapped.featureIds),
  };

  if (mapped.upgradeable === 'none') {
    const step = deployStep('main', main, addressArgs(abiEntry(main, 'constructor')?.inputs ?? [], owner), owner, artifactId);
    return { sources, contracts, steps: [step], expectations: { ...base, main: step.creates! } };
  }

  // Upgradeable: implementation, then a proxy that calls initialize(...) atomically in its constructor.
  const impl = deployStep('implementation', main, [], owner, artifactId);
  const init = abiEntry(main, 'function', 'initialize');
  if (!init) throw new BuildError('COMPILE_FAILED', 'The upgradeable contract has no initialize function.');
  const initData = encodeFunctionData({ abi: [init] as Abi, functionName: 'initialize', args: addressArgs(init.inputs ?? [], owner) });
  const proxy = mapped.upgradeable === 'uups'
    ? deployStep('proxy', contracts['ERC1967Proxy']!, [impl.creates, initData], owner, artifactId)
    : deployStep('proxy', contracts['TransparentUpgradeableProxy']!, [impl.creates, owner, initData], owner, artifactId);
  return { sources, contracts, steps: [impl, proxy], expectations: { ...base, main: proxy.creates!, implementation: impl.creates! } };
}

const TIMELOCK_ROLES = {
  proposer: keccak256(new TextEncoder().encode('PROPOSER_ROLE')),
  canceller: keccak256(new TextEncoder().encode('CANCELLER_ROLE')),
  admin: '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex,
};
const ROLE_ABI = [
  { type: 'function', name: 'grantRole', stateMutability: 'nonpayable', inputs: [{ name: 'role', type: 'bytes32' }, { name: 'account', type: 'address' }], outputs: [] },
  { type: 'function', name: 'renounceRole', stateMutability: 'nonpayable', inputs: [{ name: 'role', type: 'bytes32' }, { name: 'callerConfirmation', type: 'address' }], outputs: [] },
] as const;

/**
 * DAO package: a votes token (timestamp clock), a TimelockController and a Governor that executes through it.
 * The timelock and governor each need the other's address, so the timelock starts with the user as admin and three
 * setup calls hand control to the governor: grant PROPOSER and CANCELLER, then the user renounces admin.
 */
function buildGovernor(mapped: MappedSpec, evmVersion: string, owner: Address, artifactId: string, supplyWei: string): BuiltArtifact {
  const gov = mapped.wizardOptions!;
  const token = wizardSource('erc20', {
    name: `${String(gov['name'])} Token`, symbol: gov['symbol'] ?? 'VOTE', premint: mapped.params['initial_supply'] ?? '0',
    votes: 'timestamp', permit: true, access: false, mintable: false, burnable: false, pausable: false, upgradeable: false, info: { license: 'MIT' },
  });
  const sources = { 'Token.sol': token, 'Governor.sol': wizardSource('governor', gov), 'Helpers.sol': HELPERS_SOURCE };
  const contracts = compile(sources, evmVersion, ['TimelockController']);
  const tokenC = only(contracts, 'Token.sol');
  const govC = only(contracts, 'Governor.sol');
  const timelockC = contracts['TimelockController']!;

  const tokenStep = deployStep('token', tokenC, addressArgs(abiEntry(tokenC, 'constructor')?.inputs ?? [], owner), owner, artifactId);
  const minDelay = durationSeconds(mapped.params['timelock_delay'] ?? '1 day');
  const timelockStep = deployStep('timelock', timelockC, [minDelay, [], [zeroAddress], owner], owner, artifactId);
  const governorStep = deployStep('governor', govC,
    addressArgs(abiEntry(govC, 'constructor')?.inputs ?? [], owner, { token: tokenStep.creates!, timelock: timelockStep.creates! }), owner, artifactId);
  const call = (label: string, functionName: 'grantRole' | 'renounceRole', role: Hex, account: Address): PlannedStep => ({
    label, kind: 'contract_setup', to: timelockStep.creates!, data: encodeFunctionData({ abi: ROLE_ABI, functionName, args: [role, account] }),
  });
  return {
    sources, contracts,
    steps: [
      tokenStep, timelockStep, governorStep,
      call('grant_proposer', 'grantRole', TIMELOCK_ROLES.proposer, governorStep.creates!),
      call('grant_canceller', 'grantRole', TIMELOCK_ROLES.canceller, governorStep.creates!),
      call('renounce_admin', 'renounceRole', TIMELOCK_ROLES.admin, owner),
    ],
    expectations: {
      type: 'governor', owner, main: governorStep.creates!, upgradeable: 'none', name: String(gov['name']),
      ...(gov['symbol'] ? { symbol: String(gov['symbol']) } : {}), totalSupplyWei: supplyWei, featuresOn: [], featuresOff: [],
      governor: {
        token: tokenStep.creates!, timelock: timelockStep.creates!,
        votingDelay: durationSeconds(mapped.params['voting_delay']!).toString(),
        votingPeriod: durationSeconds(mapped.params['voting_period']!).toString(),
        quorumPercent: mapped.params['quorum_percent']!,
      },
    },
  };
}

export { TIMELOCK_ROLES };
