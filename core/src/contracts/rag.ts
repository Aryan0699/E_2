// rag.ts
// Custom contracts: (R1) a fresh LLM session turns the user's own words into a checked structure, then the Python
// RAG service (fsm-scg/rag, service.py) generates, compiles, tests and audits. Core never trusts its bytecode: the
// returned source is recompiled here with the same pinned toolchain before anything can be deployed.
//
//   RAG_SERVICE_URL    default http://127.0.0.1:8765
//   RAG_SERVICE_TOKEN  required for the custom path

const normalize = (text: string): string =>
  text.toLowerCase().replace(/[“”"'`]/g, '').replace(/\s+/g, ' ').trim();
import { currentCredential } from './llm.js';
import type { JsonLlm } from './llm.js';

export interface DeploymentParam {
  readonly name: string;
  readonly type: string;
  readonly classification: 'OWNER' | 'DEPLOYMENT_CONFIG' | 'USER_INPUT' | 'CONSTANT' | 'DERIVED';
  readonly role?: string;
  readonly defaultValue?: string;
}

export interface Extracted {
  readonly requirements: readonly { id: string; text: string; quote: string }[];
  readonly actors: readonly { role: string; can: string[]; only: string[]; cannot: string[]; quote: string }[];
  readonly value_flows: readonly { action: string; asset: 'ETH' | 'token'; direction: 'in' | 'out'; from: string; to: string; quote: string }[];
  readonly order_rules: readonly { action: string; only_after: string; quote: string }[];
  readonly invariants: readonly { text: string; quote: string }[];
  readonly deployment_config?: readonly DeploymentParam[];
  /** Only questions that BLOCK the build (no safe default). */
  readonly ambiguities: readonly string[];
  /** Defaults applied instead of asking (passed to generation as part of the requirements). */
  readonly assumptions: readonly string[];
}

const EXTRACT_SYSTEM = `You turn a user's request for a CUSTOM smart contract into a precise structure. Fresh session:
you have seen nothing else. Use only what the user wrote; never invent requirements.
PLACEHOLDERS AND VALUES:
- Numeric tokens like <Placeholder_Number7> represent REAL numbers the user provided (a percent, duration, amount, etc.).
  They are injected as compile-time constants; keep them verbatim in text and quotes. NEVER ask about them.
  ("<Placeholder_Number7>% tax" means the tax rate IS known — do not ask what it is.)
- Token names, symbols, and labels (e.g. "Zara Coin", "SC") appear verbatim — use them exactly as written in
  requirements and quotes. They are real values the user gave, NOT stand-ins.
- Address stand-ins (0x…5afeNNNN) are real Ethereum addresses provided by the user; treat as valid, known addresses.
  NEVER ask about any value that is already present in the text in any of the above forms.
Every item needs "quote": the user's exact words it comes from.
Ignore tooling and process instructions (compile/test/deploy with Remix, Hardhat, Foundry, Truffle, a solc version,
Etherscan verification, "audit it"): they are not contract requirements and never a reason for an ambiguity.
- requirements: every distinct requirement, ids R1, R2, ...
- actors: roles (e.g. owner, payer, buyer, anyone), with "can" (actions the role may do), "only" (the subset of its
  actions that the user said ONLY this role may do: "only the owner can release" -> owner.only = ["release"];
  leave it empty when the user did not restrict who may do it), and "cannot" (actions the user said it must NOT do).
  Action names are short camelCase verbs (fund, release, refund, buy, claim). The deployer is "owner".
  Keep default caller assumptions strictly inside assumptions[]—never materialize a synthetic "anyone" entry in actors[] unless the user prompt explicitly says "anyone" or "public" (like "anyone can contribute ETH" in crowdfund).
- value_flows: every movement of ETH or tokens (action, asset ETH|token, direction in = into the contract | out).
- order_rules: action X only allowed after action Y.
- invariants: things that must always hold.
- ambiguities: questions that must be answered before building. Ask in exactly two cases:
  1. MISSING: a core fact with no safe default is missing (e.g. "a contract to hold money for my friend": who
     releases it and when? "a token with some kind of fee": what fee?).
  2. MORE THAN ONE WAY: the request can reasonably be implemented in two or more ways that would behave
     DIFFERENTLY for the user: who may do something, where funds go, how much, when something is allowed, or what
     happens on failure/refund. Example: "backers get refunds if the goal fails" -> automatic refund to every backer,
     or each backer claims their own refund? Ask ONE question that names the options ("Should A or B?").
  Never ask about details with a conventional default or that do not change behaviour for the user; apply the
  default and list it in "assumptions" instead, e.g. a time lock starts at deposit, "months" = 30 days, decimals 18,
  the initial supply goes to the owner, amounts round down, anyone may call an action the user did not restrict, a fee
  is taken from the transferred amount, function and event names.
  ANSWERS ARE FINAL: lines "Clarification. Question: ... Answer (authoritative): ..." are the user's choices. Build
  exactly what the answer chose, never ask about something already answered, and take requirement quotes from the
  user's request or Answers (never from the Question text, which is the assistant's words).
  At most ONE ambiguity, the most important one. If nothing is missing and there is only one reasonable reading,
  ambiguities MUST be empty.
  Never ask how an external token/interface works internally (e.g. whether an ERC20 supports IVotes/ERC20Votes) or about admin-controlled milestone/oracle triggers—assume standard OpenZeppelin interfaces (e.g. IVotes) and admin/owner triggers.
- assumptions: the defaults you applied (short sentences).
Every requirement is {"id","text","quote"}; every actor, value flow, order rule and invariant ALSO has "quote" (the
user's exact words it comes from); every ambiguity is a plain question string.
Return JSON {"requirements":[],"actors":[],"value_flows":[],"order_rules":[],"invariants":[],"ambiguities":[],"assumptions":[]}.`;

const PLACEHOLDER = /<[A-Za-z_]+\d+>/g;
const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'for', 'and', 'or', 'with', 'is', 'be', 'in', 'on', 'at', 'by', 'it', 'its', 'as', 'per', 'each', 'every', 'should', 'must', 'will', 'can']);

/**
 * True when a clarifying question asks for something the user already gave as a placeholder: the question contains a
 * placeholder, or it asks "what/how much/how many/how long/which" about a word written right next to one
 * ("<Placeholder_Number7>% quorum" -> "What quorum percentage?").
 */
export function asksForHiddenValue(question: string, userText: string): boolean {
  if (/<[A-Za-z_]+\d+>/.test(question)) return true;
  if (!/\b(what|which|how\s+(much|many|long|often|big|large|high|low))\b/i.test(question)) return false;
  const q = question.toLowerCase();
  const near = new Set<string>();
  for (const m of userText.matchAll(PLACEHOLDER)) {
    const before = userText.slice(Math.max(0, m.index! - 40), m.index).toLowerCase().match(/[a-z]+/g) ?? [];
    const after = userText.slice(m.index! + m[0].length, m.index! + m[0].length + 40).toLowerCase().match(/[a-z]+/g) ?? [];
    // Only the nearest meaningful word on each side: the thing the hidden value IS ("quorum", "period", "days", "fee").
    const nearest = (words: string[]) => words.find((w) => w.length > 2 && !STOP.has(w));
    for (const w of [nearest([...before].reverse()), nearest(after)]) if (w) near.add(w);
  }
  for (const w of near) if (new RegExp(`\\b${w.slice(0, Math.max(4, w.length - 2))}`).test(q)) return true;
  return false;
}

const STAND_IN_ADDRESS = /0x0{32}5afe[0-9a-f]{4}/i;
const STAND_IN_TEXT = /\bValue\d+\b/;

/**
 * True when a clarifying question asks for an identity the user already gave but redaction replaced with a stand-in
 * (surrogates.ts: an address 0x…5afeNNNN, a name ValueN). Only asks for an address/recipient or a name count; with no
 * stand-in in the text, a missing value is genuinely missing and must still be asked for.
 */
export function asksForRedactedValue(question: string, userText: string): boolean {
  if (STAND_IN_ADDRESS.test(userText) && /\b(address|wallet|recipient|receiver|beneficiary|payee)\b/i.test(question)) return true;
  return STAND_IN_TEXT.test(userText) && /\b(name|named|called|title)\b/i.test(question);
}

const QUESTION_WORDS = new Set(['what', 'which', 'who', 'whom', 'how', 'when', 'where', 'why', 'would', 'could', 'does',
  'able', 'allowed', 'want', 'you', 'like', 'please']);
const stems = (text: string) => new Set((text.toLowerCase().match(/[a-z]+/g) ?? [])
  .filter((w) => w.length > 2 && !STOP.has(w) && !QUESTION_WORDS.has(w)).map((w) => w.slice(0, 5)));

/**
 * True when the question repeats one already answered in this run ("Clarification. Question: …" lines, store.ts):
 * at least two of its content words, and three quarters of them, appear in an earlier question. A different question
 * on the same topic ("What happens to the funds after a cancellation?") still goes through.
 */
export function alreadyAnswered(question: string, userText: string): boolean {
  const asked = stems(question);
  if (asked.size < 2) return false;
  for (const m of userText.matchAll(/^Clarification\. Question: (.*)$/gm)) {
    const earlier = stems(m[1]!);
    const shared = [...asked].filter((w) => earlier.has(w)).length;
    if (shared >= 2 && shared / asked.size >= 0.75) return true;
  }
  return false;
}

export interface ExtractionResult {
  readonly extracted: Extracted;
  /** Requirements dropped because their quote is not the user's words (possible invention). */
  readonly droppedQuotes: number;
  /** Actors/flows/rules/invariants kept although their quote could not be verified (marked verified: false). */
  readonly unverifiedItems: number;
  /** The model's output exactly as returned, for diagnosis. */
  readonly raw: unknown;
}

/**
 * R1. Fresh-session extraction. Requirements must quote the user's exact words or they are dropped (an invented
 * requirement is the dangerous failure). Actors, value flows, order rules and invariants are structure derived from
 * those requirements: they are kept even when their quote is missing or not verbatim, flagged `verified: false`,
 * because dropping them silently removes the permission/money-flow/order tests built from them.
 */
export async function extractRequirements(llm: JsonLlm, userText: string): Promise<ExtractionResult> {
  const raw = await llm.json<Record<string, unknown>>(EXTRACT_SYSTEM, `User request:\n${userText}`);
  const haystack = normalize(userText);
  let dropped = 0;
  let unverified = 0;
  // A quote may come as one string, a list of strings, or fragments joined with "..."/"…". Every fragment must be the
  // user's own words (trailing punctuation ignored). Used to drop requirements and to flag structure items.
  const fragments = (quote: unknown): string[] =>
    (Array.isArray(quote) ? quote : [quote])
      .flatMap((q) => (typeof q === 'string' ? q.split(/\s*(?:\.{3}|…)\s*/) : [null as unknown as string]))
      .map((f) => (typeof f === 'string' ? normalize(f).replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, '') : f));
  const verbatim = (quote: unknown): boolean => {
    const parts = fragments(quote).filter((f) => f !== '');
    return parts.length > 0 && parts.every((f) => typeof f === 'string' && haystack.includes(f));
  };
  const keep = <T extends { quote?: unknown }>(items: unknown): T[] =>
    (Array.isArray(items) ? items : [])
      .filter((item: T) => {
        const record = (item ?? {}) as Record<string, unknown>;
        const ok = verbatim(record['quote'] ?? record['quotes']);
        if (!ok) dropped += 1;
        return ok;
      })
      .map((item: T) => ({ ...item, quote: Array.isArray(item.quote) ? item.quote.join(' … ') : item.quote })) as T[];
  // Models vary the field names ("text" / "requirement" / "description"; questions as strings or {question}).
  const textOf = (item: unknown, ...keys: string[]): string => {
    if (typeof item === 'string') return item;
    const record = (item ?? {}) as Record<string, unknown>;
    const value = keys.map((k) => record[k]).find((v) => typeof v === 'string' && v.trim());
    return typeof value === 'string' ? value : '';
  };
  const requirements = keep<Extracted['requirements'][number]>(raw['requirements']).map((r, i) => ({
    id: `R${i + 1}`, text: textOf(r, 'text', 'requirement', 'description', 'quote'), quote: r.quote,
  }));
  const list = (items: unknown, ...keys: string[]) =>
    (Array.isArray(items) ? items : []).map((item) => textOf(item, ...keys)).filter((text) => text.trim().length > 0);
  const strings = (value: unknown): string[] =>
    (Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).map(String).filter((s) => s.trim());
  const quoteOf = (record: Record<string, unknown>): unknown => record['quote'] ?? record['quotes'] ?? record['evidence'] ?? record['source'];
  // Second way to verify a structure item: every word of its action names occurs in the VERIFIED requirements
  // (e.g. actor buyer.only = ["confirmDelivery"] is backed by R3 "Only the buyer can confirm delivery").
  const requirementWords = new Set(normalize(requirements.map((r) => `${r.text} ${r.quote}`).join(' ')).split(/[^a-z0-9<>]+/).filter(Boolean));
  const wordsOf = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const backedByRequirements = (names: readonly string[]) => {
    const words = names.flatMap(wordsOf);
    return words.length > 0 && words.every((w) => requirementWords.has(w) || [...requirementWords].some((r) => r.startsWith(w) || w.startsWith(r) && r.length > 3));
  };
  /** Structure items: normalized field names, kept even when unverified (flagged with how they were verified). */
  const structure = <T>(items: unknown, shape: (record: Record<string, unknown>) => T | null, names: (item: T) => string[] = () => []) =>
    (Array.isArray(items) ? items : []).flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const record = item as Record<string, unknown>;
      const shaped = shape(record);
      if (!shaped) return [];
      const quote = quoteOf(record);
      const verifiedBy = verbatim(quote) ? 'quote' : backedByRequirements(names(shaped)) ? 'requirement' : 'none';
      if (verifiedBy === 'none') unverified += 1;
      return [{ ...shaped, quote: Array.isArray(quote) ? quote.map(String).join(' … ') : typeof quote === 'string' ? quote : '', verified: verifiedBy !== 'none', verifiedBy }];
    });
  const text = (record: Record<string, unknown>, ...keys: string[]) => textOf(record, ...keys).trim();

  const actors = structure(raw['actors'], (r) => {
    const role = text(r, 'role', 'name', 'actor', 'who');
    return role ? { role, can: strings(r['can'] ?? r['actions'] ?? r['may']), only: strings(r['only'] ?? r['exclusive']), cannot: strings(r['cannot'] ?? r['must_not'] ?? r['forbidden']) } : null;
  }, (a) => [...a.can, ...a.only]);
  const valueFlows = structure(raw['value_flows'] ?? raw['valueFlows'] ?? raw['flows'], (r) => {
    const action = text(r, 'action', 'function', 'name');
    const asset = /token|erc/i.test(text(r, 'asset', 'currency')) ? 'token' : 'ETH';
    const direction = /^out|withdraw|send|pay/i.test(text(r, 'direction')) ? 'out' : 'in';
    return action ? { action, asset, direction, from: text(r, 'from', 'payer', 'sender'), to: text(r, 'to', 'recipient', 'payee') } : null;
  }, (f) => [f.action]);
  const orderRules = structure(raw['order_rules'] ?? raw['orderRules'] ?? raw['ordering'], (r) => {
    const action = text(r, 'action', 'then');
    const onlyAfter = text(r, 'only_after', 'onlyAfter', 'after', 'requires', 'prerequisite');
    return action && onlyAfter ? { action, only_after: onlyAfter } : null;
  }, (o) => [o.action, o.only_after]);
  const invariants = structure(raw['invariants'], (r) => {
    const t = text(r, 'text', 'invariant', 'description', 'rule');
    return t ? { text: t } : null;
  });
  // Synthesize or extract deployment_config based on actors and raw deployment_config
  const rawParams = Array.isArray(raw['deployment_config']) ? raw['deployment_config'] : (Array.isArray(raw['deploymentConfig']) ? raw['deploymentConfig'] : []);
  const deployment_config: DeploymentParam[] = [
    { name: 'initialOwner', type: 'address', classification: 'OWNER', role: 'owner' }
  ];
  for (const p of rawParams) {
    if (p && typeof p === 'object') {
      const name = text(p, 'name');
      const type = text(p, 'type') || 'address';
      const classification = (text(p, 'classification') as DeploymentParam['classification']) || 'DEPLOYMENT_CONFIG';
      const role = text(p, 'role');
      if (name && name !== 'initialOwner') {
        deployment_config.push({ name, type, classification, ...(role ? { role } : {}) });
      }
    }
  }
  // Ensure every distinct non-deployer actor with incoming funds/fees or distinct administrative authority has a configuration
  for (const a of (actors as { role: string }[])) {
    const roleLower = a.role.toLowerCase();
    if (['owner', 'stranger', 'anyone', 'everyone', 'public', 'caller', 'sender', 'holder'].includes(roleLower)) continue;
    if (!deployment_config.some((p) => p.role?.toLowerCase() === roleLower || p.name.toLowerCase().includes(roleLower))) {
      deployment_config.push({
        name: `initial${a.role.charAt(0).toUpperCase()}${a.role.slice(1)}`,
        type: 'address',
        classification: 'DEPLOYMENT_CONFIG',
        role: a.role,
      });
    }
  }
  return {
    extracted: {
      requirements,
      actors: actors as unknown as Extracted['actors'],
      value_flows: valueFlows as unknown as Extracted['value_flows'],
      order_rules: orderRules as unknown as Extracted['order_rules'],
      invariants: invariants as unknown as Extracted['invariants'],
      deployment_config,
      // Never ask the user for a value they already gave (behind a placeholder or a stand-in) or a question already answered.
      ambiguities: list(raw['ambiguities'] ?? raw['questions'], 'question', 'text')
        .filter((q) => !asksForHiddenValue(q, userText) && !asksForRedactedValue(q, userText) && !alreadyAnswered(q, userText))
        .slice(0, 3),
      assumptions: (() => {
        const listAssumptions = list(raw['assumptions'] ?? raw['defaults'], 'assumption', 'text').slice(0, 10);
        if (!listAssumptions.some((a) => /owner|deployer/i.test(a))) {
          listAssumptions.push('Initial contract ownership is assigned to the deployer address by default.');
        }
        return listAssumptions;
      })(),
    },
    droppedQuotes: dropped,
    unverifiedItems: unverified,
    raw,
  };
}

export interface RagJobStatus {
  readonly job_id: string;
  readonly status: 'queued' | 'running' | 'failed' | 'succeeded';
  readonly stage: string | null;
  readonly failure: { stage: string; code: string; message: string } | null;
  readonly result: null | {
    contract_name: string;
    source: string;
    requirements_mapping: { requirement_id: string; functions: string[] }[];
    reports: Record<string, unknown>;
    untested_requirements: string[];
    llm_calls: number;
  };
}

export interface RagClient {
  submit(job: Record<string, unknown>): Promise<void>;
  status(jobId: string): Promise<RagJobStatus>;
}

/** A custom-contract job needs the user's model key; the RAG service has none of its own. */
export class RagKeyError extends Error {
  readonly code = 'MODEL_KEY_MISSING';
  constructor() {
    super('No model key is set up yet. Add your OpenAI (or compatible) key in Settings → API keys.');
    this.name = 'RagKeyError';
  }
}

export function ragClientFromEnv(env: NodeJS.ProcessEnv = process.env): RagClient | null {
  const token = env['RAG_SERVICE_TOKEN'];
  if (!token) return null;
  const base = (env['RAG_SERVICE_URL'] || 'http://127.0.0.1:8765').replace(/\/$/, '');
  const request = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${base}${path}`, {
      ...init, signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', 'x-rag-token': token, ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`RAG service HTTP ${res.status}`);
    return res.json() as Promise<unknown>;
  };
  return {
    async submit(job) {
      // The user's own keys travel as headers for this one job: the RAG service keeps them in memory only and never
      // writes them into the job folder. No model key = no job (the service has no key of its own).
      const own = currentCredential();
      const apiKey = own?.apiKey || env['CONTRACT_LLM_API_KEY'] || '';
      if (!apiKey) throw new RagKeyError();
      const headers: Record<string, string> = { 'x-model-key': apiKey };
      headers['x-model-api'] = own?.api ?? (env['CONTRACT_LLM_API'] === 'responses' ? 'responses' : 'chat_completions');
      const baseUrl = own ? own.baseURL : env['CONTRACT_LLM_BASE_URL'];
      const model = own ? (own.model ?? env['OPENAI_MODEL'] ?? 'gpt-5-mini') : env['CONTRACT_LLM_MODEL'];
      if (baseUrl) headers['x-model-base-url'] = baseUrl;
      if (model) headers['x-model-name'] = model;
      const pinecone = own?.pineconeKey || env['PINECONE_API_KEY'];
      if (pinecone) headers['x-pinecone-key'] = pinecone;
      await request('/jobs', { method: 'POST', body: JSON.stringify(job), headers });
    },
    async status(jobId) { return await request(`/jobs/${encodeURIComponent(jobId)}`) as RagJobStatus; },
  };
}

/** The RAG service's retrieval index, built in the user's own Pinecone account (Settings → API keys → Pinecone). */
export interface RagIndexStatus {
  readonly corpus: 'ready' | 'missing';
  readonly index: 'missing' | 'building' | 'ready' | 'failed';
  /** False when the index was built with a different Pinecone key than the user's. */
  readonly owner_matches?: boolean;
  readonly error?: string;
}

export interface RagIndexClient {
  /** Starts building (asynchronous on the service). */
  build(pineconeKey: string): Promise<{ status: string }>;
  status(pineconeKey?: string): Promise<RagIndexStatus>;
}

export function ragIndexClientFromEnv(env: NodeJS.ProcessEnv = process.env): RagIndexClient | null {
  const token = env['RAG_SERVICE_TOKEN'];
  if (!token) return null;
  const base = (env['RAG_SERVICE_URL'] || 'http://127.0.0.1:8765').replace(/\/$/, '');
  const call = async (path: string, method: 'GET' | 'POST', pineconeKey?: string) => {
    const res = await fetch(`${base}${path}`, {
      method, signal: AbortSignal.timeout(15_000),
      headers: { 'x-rag-token': token, ...(pineconeKey ? { 'x-pinecone-key': pineconeKey } : {}) },
    });
    if (!res.ok) throw new Error(`RAG service HTTP ${res.status}`);
    return res.json() as Promise<unknown>;
  };
  return {
    async build(pineconeKey) { return await call('/index/build', 'POST', pineconeKey) as { status: string }; },
    async status(pineconeKey) { return await call('/index/status', 'GET', pineconeKey) as RagIndexStatus; },
  };
}
