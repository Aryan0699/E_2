// catalog.ts
// The ONE place that says what the OpenZeppelin Wizard path can build. Everything else reads from here:
// the tool descriptions, the zod spec, the Wizard mapping, the router, the intent checks, the simulator
// probes and the evaluation. To support a new Wizard feature, add one entry here.

/** generic = a plain (non-token) OpenZeppelin contract: the Wizard's "custom" kind (pausable, access control, upgradeable). */
export const CONTRACT_TYPES = ['erc20', 'erc721', 'erc1155', 'governor', 'generic'] as const;
export type ContractType = (typeof CONTRACT_TYPES)[number];

export const UPGRADEABILITY = ['none', 'uups', 'transparent'] as const;
export type Upgradeability = (typeof UPGRADEABILITY)[number];

/** Wizard options object being built (shape depends on the contract type). */
export type WizardOptions = Record<string, unknown>;

export interface FeatureDef {
  readonly id: string;
  readonly types: readonly ContractType[];
  /** Strict one-line meaning; used by the LLM judge and shown to the LLM. */
  readonly definition: string;
  /** Things users say that sound like this feature but are NOT it (they need custom code). */
  readonly notThis?: readonly string[];
  /** Sets the Wizard option(s). */
  readonly apply: (options: WizardOptions) => void;
  /**
   * Other feature ids this one cannot work without. `mapSpec` turns each on as well, because the Wizard
   * silently ignores an option whose prerequisite is off (e.g. `incremental` without `mintable`).
   */
  readonly requires?: readonly string[];
  /** Function signatures the deployed contract must have when the feature is on, and must NOT have when off. */
  readonly functions: readonly string[];
}

export interface ParamDef {
  readonly id: string;
  readonly types: readonly ContractType[];
  readonly kind: 'token_amount' | 'percent' | 'duration' | 'uri' | 'uint';
  readonly definition: string;
  readonly required?: boolean;
  readonly apply: (options: WizardOptions, value: string) => void;
}

const ERC20_LIKE: readonly ContractType[] = ['erc20'];
const TOKENS: readonly ContractType[] = ['erc20', 'erc721', 'erc1155'];
const TOKENS_AND_GENERIC: readonly ContractType[] = [...TOKENS, 'generic'];

export const FEATURES: readonly FeatureDef[] = [
  {
    id: 'mintable', types: TOKENS,
    definition: 'The owner can create new tokens at any time (no supply cap).',
    notThis: ['a maximum/capped total supply', 'anyone can mint by paying (a sale)', 'mint limits per wallet'],
    apply: (o) => { o['mintable'] = true; },
    functions: [],
  },
  {
    id: 'burnable', types: TOKENS,
    definition: 'Holders can destroy their own tokens.',
    notThis: ['automatic burn of a percentage on every transfer'],
    apply: (o) => { o['burnable'] = true; },
    functions: ['burn(uint256)'],
  },
  {
    id: 'pausable', types: TOKENS_AND_GENERIC,
    definition: 'The owner (or PAUSER role) can pause and unpause the contract globally (all token transfers for a token).',
    notThis: ['tokens locked or vested until a date', 'freezing one specific account', 'trading opens at a launch time'],
    apply: (o) => { o['pausable'] = true; },
    functions: ['pause()', 'unpause()'],
  },
  {
    id: 'access_roles', types: TOKENS_AND_GENERIC,
    definition: 'Role-based access control (OpenZeppelin AccessControl: admin, pauser, minter... roles) instead of a single owner.',
    notThis: ['allowlists/whitelists of users', 'blocklists or freezing accounts', 'multisig approval rules'],
    apply: (o) => { o['access'] = 'roles'; },
    functions: ['grantRole(bytes32,address)'],
  },
  {
    id: 'permit', types: ERC20_LIKE,
    definition: 'Gasless approvals via signatures (EIP-2612 permit).',
    apply: (o) => { o['permit'] = true; },
    functions: ['permit(address,address,uint256,uint256,uint8,bytes32,bytes32)'],
  },
  {
    id: 'votes', types: ['erc20', 'erc721'],
    definition: 'Token keeps voting checkpoints so holders can delegate votes (used by a Governor). Does NOT create a DAO by itself.',
    notThis: ['a full DAO where holders propose and vote (use contract_type governor)'],
    apply: (o) => { o['votes'] = 'timestamp'; },
    functions: ['delegate(address)'],
  },
  {
    id: 'flash_minting', types: ERC20_LIKE,
    definition: 'Built-in flash loans of the token (ERC-3156), returned in the same transaction.',
    apply: (o) => { o['flashmint'] = true; },
    functions: ['flashLoan(address,address,uint256,bytes)'],
  },
  {
    id: 'enumerable', types: ['erc721'],
    definition: 'On-chain enumeration of all NFTs and of each owner\'s NFTs.',
    apply: (o) => { o['enumerable'] = true; },
    functions: ['tokenOfOwnerByIndex(address,uint256)'],
  },
  {
    id: 'uri_storage', types: ['erc721'],
    definition: 'Each NFT can have its own metadata URI set at mint.',
    apply: (o) => { o['uriStorage'] = true; },
    functions: [],
  },
  {
    id: 'auto_increment_ids', types: ['erc721'],
    definition: 'Token ids are assigned automatically 0,1,2,... on mint. Implies mintable: the owner mints with safeMint(address).',
    apply: (o) => { o['incremental'] = true; },
    // The Wizard only emits the auto-incrementing `safeMint` when `mintable` is on; without it `incremental` is dropped.
    requires: ['mintable'],
    functions: ['safeMint(address)'],
  },
  {
    id: 'supply_tracking', types: ['erc1155'],
    definition: 'Tracks total supply per token id.',
    apply: (o) => { o['supply'] = true; },
    functions: ['totalSupply(uint256)'],
  },
  {
    id: 'updatable_uri', types: ['erc1155'],
    definition: 'The owner can change the metadata URI later.',
    apply: (o) => { o['updatableUri'] = true; },
    functions: ['setURI(string)'],
  },
];

export const PARAMS: readonly ParamDef[] = [
  {
    id: 'initial_supply', types: [...ERC20_LIKE, 'governor'], kind: 'token_amount',
    definition: 'Whole tokens minted to the deployer at creation (e.g. "1000000"). For a governor: supply of its new voting token.',
    apply: (o, v) => { o['premint'] = v; },
  },
  {
    id: 'base_uri', types: ['erc721'], kind: 'uri',
    definition: 'Metadata base URI, e.g. "ipfs://<cid>/".',
    apply: (o, v) => { o['baseUri'] = v; },
  },
  {
    id: 'uri', types: ['erc1155'], kind: 'uri', required: true,
    definition: 'Metadata URI template, e.g. "ipfs://<cid>/{id}.json".',
    apply: (o, v) => { o['uri'] = v; },
  },
  {
    id: 'voting_delay', types: ['governor'], kind: 'duration', required: true,
    definition: 'Time between a proposal and the start of voting, e.g. "1 day".',
    apply: (o, v) => { o['delay'] = v; },
  },
  {
    id: 'voting_period', types: ['governor'], kind: 'duration', required: true,
    definition: 'How long voting stays open, e.g. "1 week".',
    apply: (o, v) => { o['period'] = v; },
  },
  {
    id: 'quorum_percent', types: ['governor'], kind: 'percent', required: true,
    definition: 'Share of total voting power that must vote for a proposal to be valid (1-100).',
    apply: (o, v) => { o['quorumMode'] = 'percent'; o['quorumPercent'] = Number(v); },
  },
  {
    id: 'proposal_threshold', types: ['governor'], kind: 'token_amount',
    definition: 'Votes needed to create a proposal (whole tokens, default 0).',
    apply: (o, v) => { o['proposalThreshold'] = v; },
  },
  {
    id: 'timelock_delay', types: ['governor'], kind: 'duration',
    definition: 'Delay before a passed proposal can execute (default "1 day").',
    apply: () => { /* used by the deploy plan, not a Wizard option */ },
  },
];

export const featureById = new Map(FEATURES.map((f) => [f.id, f]));
export const paramById = new Map(PARAMS.map((p) => [p.id, p]));

export function featuresFor(type: ContractType): FeatureDef[] {
  return FEATURES.filter((f) => f.types.includes(type));
}

export function paramsFor(type: ContractType): ParamDef[] {
  return PARAMS.filter((p) => p.types.includes(type));
}

/** Requests the Wizard path can never satisfy (always custom/RAG). Shown to the LLM. */
export const NOT_SUPPORTED = [
  'transfer taxes/fees, reflections, auto-liquidity',
  'maximum/capped total supply, max per wallet, max per transaction',
  'token sales, presales, crowdfunding, whitelist-only buying',
  'vesting, time locks, staking, rewards, airdrops with claims',
  'escrow, auctions, lotteries, marketplaces, multisig rules',
  'royalties (ERC-2981), soulbound/non-transferable tokens',
  'allowlists/whitelists, blocklists, freezing accounts (need unaudited community contracts)',
];

/** The LLM-facing summary of the Wizard path (tool descriptions and the judge prompt). */
export function catalogForLlm(): string {
  const lines: string[] = [];
  lines.push('OpenZeppelin (standard) contract types: ' + CONTRACT_TYPES.join(', ') + '. Any of them can be upgradeable: none | uups | transparent (governor: none only).');
  lines.push('generic = a plain non-token contract made ONLY of OpenZeppelin building blocks (pausable, access_roles, upgradeable proxy) and nothing else: it has no business functions of its own. If the user wants the contract to DO something (store data, hold funds, run a process), it is not generic.');
  lines.push('How to judge: list every requirement in the user request; each must map to exactly one entry below with the same meaning. Anything else goes in extra_requirements (or use build_custom_contract).');
  for (const f of FEATURES) {
    const not = f.notThis?.length ? ` NOT: ${f.notThis.join('; ')}.` : '';
    lines.push(`feature ${f.id} [${f.types.join('/')}]: ${f.definition}${not}`);
  }
  for (const p of PARAMS) lines.push(`param ${p.id} [${p.types.join('/')}] (${p.kind}): ${p.definition}`);
  lines.push('Never standard (needs custom code): ' + NOT_SUPPORTED.join('; ') + '.');
  return lines.join('\n');
}

/**
 * Tool arguments that are literal text the user typed (a token name/symbol), per tool. In these fields the reference
 * gate replaces a firewall placeholder with the user's ORIGINAL words ("<Contact_name1> Coin" -> "Shreyas Coin"),
 * instead of resolving it as an identity.
 */
export const LITERAL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  build_standard_contract: ['spec.name', 'spec.symbol'],
  build_custom_contract: ['name', 'symbol'],
};
