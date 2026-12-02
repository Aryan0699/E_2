// spec.ts
// The contract spec the LLM writes, and its mapping onto Wizard option
// Anything the catalog cannot express becomes a "leftover": a requirement only custom code (RAG) can meet.

import { z } from 'zod';

import {
  CONTRACT_TYPES, UPGRADEABILITY, featureById, paramById,
  type ContractType, type Upgradeability, type WizardOptions,
} from './catalog.js';

const Quote = z.string().trim().min(1).max(300);

export const ContractSpecSchema = z.object({
  contract_type: z.enum([...CONTRACT_TYPES, 'custom']).describe('Standard type, or custom when no standard type fits.'),
  name: z.string().trim().min(1).max(64).describe('Contract/token name exactly as the user wrote it (placeholders allowed).'),
  symbol: z.string().trim().min(1).max(16).optional().describe('Ticker, exactly as the user wrote it.'),
  upgradeable: z.enum(UPGRADEABILITY).default('none'),
  features: z.array(z.object({
    id: z.string().trim().min(1).max(64),
    quote: Quote.describe("The user's exact words that ask for this feature."),
  }).strict()).max(20).default([]),
  params: z.array(z.object({
    id: z.string().trim().min(1).max(64),
    value: z.string().trim().min(1).max(200),
    quote: Quote,
  }).strict()).max(20).default([]),
  extra_requirements: z.array(z.object({
    text: z.string().trim().min(1).max(500).describe('A requirement no listed feature/param covers.'),
    quote: Quote,
  }).strict()).max(30).default([]).describe('Everything else the user asked for. Never drop a requirement.'),
  description: z.string().trim().min(1).max(2000).describe("Full restatement of everything the user asked for."),
}).strict();

export type ContractSpec = z.infer<typeof ContractSpecSchema>;

export interface Leftover {
  readonly text: string;
  readonly quote: string;
  readonly reason: 'extra_requirement' | 'unknown_feature' | 'unknown_param' | 'feature_not_for_type' | 'custom_type';
}

export interface MappedSpec {
  readonly type: ContractType | 'custom';
  readonly upgradeable: Upgradeability;
  readonly wizardOptions: WizardOptions | null;
  readonly featureIds: readonly string[];
  readonly params: Readonly<Record<string, string>>;
  /** Non-empty = the Wizard path cannot build this; route to RAG. */
  readonly leftovers: readonly Leftover[];
  /** Bad values: returned to the LLM to fix, never routed. */
  readonly errors: readonly string[];
  /** A question to ask the user (missing required info). */
  readonly clarification: string | null;
}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} .'&-]{0,63}$/u;
const SYMBOL = /^[A-Za-z0-9]{1,11}$/;
const UINT = /^(0|[1-9][0-9]{0,30})$/;
const DECIMAL = /^(0|[1-9][0-9]{0,30})(\.[0-9]{1,18})?$/;
const DURATION = /^[1-9][0-9]{0,5} (second|minute|hour|day|week|month|year)s?$/;
const URI = /^(ipfs|https|ar):\/\/[^\s"'\\]{1,180}$/;
const PLACEHOLDER = /<[A-Za-z_]+\d+>/;

/** Values that must never be passed as literals (unresolved placeholders, addresses). */
function literalProblem(field: string, value: string): string | null {
  if (PLACEHOLDER.test(value)) return `${field} still contains a placeholder; it could not be resolved.`;
  if (/0x[0-9a-fA-F]{6,}/.test(value)) return `${field} must not contain an address or hex value.`;
  return null;
}

function checkParam(kind: string, value: string): boolean {
  switch (kind) {
    case 'token_amount': return DECIMAL.test(value.replace(/,/g, ''));
    case 'percent': return UINT.test(value) && Number(value) >= 1 && Number(value) <= 100;
    case 'duration': return DURATION.test(value);
    case 'uri': return URI.test(value);
    case 'uint': return UINT.test(value);
    default: return false;
  }
}

export function mapSpec(spec: ContractSpec): MappedSpec {
  const errors: string[] = [];
  const leftovers: Leftover[] = spec.extra_requirements.map((r) => ({ ...r, reason: 'extra_requirement' as const }));
  const type = spec.contract_type;

  const nameProblem = literalProblem('name', spec.name) ?? (NAME.test(spec.name) ? null : 'name has unsupported characters.');
  if (nameProblem) errors.push(nameProblem);
  if (spec.symbol !== undefined) {
    const symbolProblem = literalProblem('symbol', spec.symbol) ?? (SYMBOL.test(spec.symbol) ? null : 'symbol must be 1-11 letters/digits.');
    if (symbolProblem) errors.push(symbolProblem);
  }

  if (type === 'custom') {
    leftovers.push({ text: spec.description, quote: spec.description.slice(0, 300), reason: 'custom_type' });
    return { type, upgradeable: spec.upgradeable, wizardOptions: null, featureIds: [], params: {}, leftovers, errors, clarification: null };
  }

  const options: WizardOptions = {
    // Everything explicit and off unless requested (overrides Wizard defaults such as permit: true).
    name: spec.name, access: false, upgradeable: false, info: { license: 'MIT' },
    burnable: false, pausable: false, mintable: false, permit: false, votes: false, flashmint: false,
    enumerable: false, uriStorage: false, incremental: false, supply: false, updatableUri: false,
    premint: '0', callback: false, crossChainBridging: false,
  };
  if (spec.symbol !== undefined) options['symbol'] = spec.symbol;

  const featureIds: string[] = [];
  for (const f of spec.features) {
    const def = featureById.get(f.id);
    if (!def) { leftovers.push({ text: f.id, quote: f.quote, reason: 'unknown_feature' }); continue; }
    if (!def.types.includes(type)) { leftovers.push({ text: f.id, quote: f.quote, reason: 'feature_not_for_type' }); continue; }
    if (!featureIds.includes(f.id)) { def.apply(options); featureIds.push(f.id); }
  }

  // A feature the Wizard would silently drop without its prerequisite turns that prerequisite on too, so the
  // generated contract matches what the user asked for and featuresOn/featuresOff stay truthful.
  for (const id of [...featureIds]) {
    for (const required of featureById.get(id)?.requires ?? []) {
      const def = featureById.get(required);
      if (!def || !def.types.includes(type) || featureIds.includes(required)) continue;
      def.apply(options);
      featureIds.push(required);
    }
  }

  const params: Record<string, string> = {};
  for (const p of spec.params) {
    const def = paramById.get(p.id);
    if (!def || !def.types.includes(type)) { leftovers.push({ text: `${p.id}=${p.value}`, quote: p.quote, reason: 'unknown_param' }); continue; }
    const value = def.kind === 'token_amount' ? p.value.replace(/,/g, '') : p.value;
    if (!checkParam(def.kind, value)) { errors.push(`${p.id} has an invalid ${def.kind} value.`); continue; }
    def.apply(options, value);
    params[p.id] = value;
  }

  let clarification: string | null = null;
  for (const def of [...paramById.values()]) {
    if (def.required && def.types.includes(type) && params[def.id] === undefined) {
      clarification ??= `What should the ${def.id.replace(/_/g, ' ')} be? (${def.definition})`;
    }
  }
  const noSupply = params['initial_supply'] === undefined || Number(params['initial_supply']) === 0;
  if (type === 'erc20' && !featureIds.includes('mintable') && noSupply) {
    clarification ??= 'How many tokens should be created at launch? (Or should the owner be able to mint later?)';
  }
  if (type === 'governor' && noSupply) clarification ??= 'How many voting tokens should be created for the DAO at launch?';
  if (type !== 'erc1155' && type !== 'generic' && spec.symbol === undefined) clarification ??= 'What symbol (ticker) should the token have?';

  if (type === 'governor') {
    if (spec.upgradeable !== 'none') errors.push('Upgradeable governors are not supported; use upgradeable "none".');
    Object.assign(options, { clockMode: 'timestamp', timelock: 'openzeppelin', votes: 'erc20votes', settings: true, storage: false });
  } else {
    options['upgradeable'] = spec.upgradeable === 'none' ? false : spec.upgradeable;
    // Ownable whenever anything needs an owner, upgrades included (the Wizard would also force it).
    if (featureIds.some((id) => ['mintable', 'pausable', 'updatable_uri'].includes(id)) || spec.upgradeable !== 'none') options['access'] = 'ownable';
    // Role-based access replaces the single owner whenever the user asked for it.
    if (featureIds.includes('access_roles')) options['access'] = 'roles';
  }

  return { type, upgradeable: spec.upgradeable, wizardOptions: errors.length ? null : options, featureIds, params, leftovers, errors, clarification };
}
