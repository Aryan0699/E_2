// surrogates.ts
// Sensitive values never reach the custom-contract (RAG) service or its LLM. Only two kinds of data are redacted:
//   - addresses  -> fixed stand-in addresses (0x...5afeNNNN); restored only where that exact literal appears;
//   - numbers    -> stay as placeholder tokens in all text so no LLM ever sees the numeric value; the generator
//                   writes them as a Solidity identifier (PH_NUMBER_7); the real value travels in a separate
//                   "bindings" field to our RAG service, which substitutes it when compiling/testing.
// Token names, symbols, labels and similar public blockchain data pass through verbatim (not redacted).
// Any resolved address still present in the input (e.g. inside a spec) is swapped for its stand-in too.

import { getAddress, isAddress } from 'viem';

const TOKEN = /<[A-Za-z_]+\d+>/g;
const NUMERIC = /number|amount|percent|duration|date|time|count|quantity/i;
// Token names, symbols, labels etc. are public blockchain data — never redact them.
const NON_SENSITIVE = /^(name|symbol|ticker|label|title)$/i;

const REDACT_LOG = process.env.REDACT_LOG !== 'false'; // set REDACT_LOG=false to silence

function log(msg: string) {
  if (!REDACT_LOG) return;
  process.stderr.write(`[redact] ${msg}\n`);
}

function mask(value: string): string {
  if (value.startsWith('0x') && value.length === 42) return `${value.slice(0, 6)}…${value.slice(-4)}`;
  if (value.length > 20) return `${value.slice(0, 10)}…`;
  return value;
}

/**
 * CONTRACT_LLM_REDACTION: whether the contract pipeline swaps names and addresses for stand-ins (Value1, 0x…5aFE0001)
 * before its LLM calls (requirement extraction, RAG generation and tests).
 *   off (default): the user's request goes to those LLMs exactly as typed (real names, real addresses).
 *   on:            stand-ins are applied and the real values are put back into the generated source afterwards.
 * Only affects the contract pipeline; the wallet agent always gets the firewall's placeholders.
 */
export function contractRedactionOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env['CONTRACT_LLM_REDACTION'] ?? 'off').trim().toLowerCase() === 'on';
}

/** No stand-ins: nothing to swap out, nothing to restore. */
export const NO_SURROGATES: SurrogatePlan = { outbound: {}, restore: [], bindings: [] };

export interface SurrogatePlan {
  /** placeholder -> stand-in (what the RAG service sees) */
  readonly outbound: Readonly<Record<string, string>>;
  /** Numbers: placeholder -> Solidity identifier + real value (for the RAG service's compiler/tests, never prompts). */
  readonly bindings: readonly { readonly token: string; readonly identifier: string; readonly value: string }[];
  /** stand-in -> real value + how it may be restored */
  readonly restore: readonly { readonly surrogate: string; readonly real: string; readonly kind: 'text' | 'address'; readonly placeholder?: string }[];
}

const standInAddress = (i: number) => getAddress(`0x${'0'.repeat(32)}5afe${i.toString(16).padStart(4, '0')}`);

/** Stand-ins for every placeholder in `values` (placeholder -> real value from the reference gate). */
export function planSurrogates(values: Readonly<Record<string, string>>): SurrogatePlan {
  const outbound: Record<string, string> = {};
  const restore: { surrogate: string; real: string; kind: 'text' | 'address'; placeholder?: string }[] = [];
  const bindings: { token: string; identifier: string; value: string }[] = [];
  let n = 0;
  for (const [placeholder, real] of Object.entries(values)) {
    const kind = placeholder.slice(1, -1).replace(/\d+$/, '');
    const number = numericValue(real);
    if (NUMERIC.test(kind) && number !== null) {
      outbound[placeholder] = placeholder; // unchanged in all text: no LLM ever sees the value
      const binding = { token: placeholder, identifier: identifierFor(placeholder), value: number };
      bindings.push(binding);
      log(`  numeric  ${placeholder} → ${binding.identifier} (value kept in bindings, never in text)`);
      continue;
    }
    // Token names, symbols, etc. are public by design — pass through verbatim, no surrogate needed.
    if (NON_SENSITIVE.test(kind) && !isAddress(real.trim(), { strict: false })) {
      outbound[placeholder] = real;
      log(`  public   ${placeholder} → "${real}" (name/symbol, not redacted)`);
      continue;
    }
    n += 1;
    if (isAddress(real.trim(), { strict: false })) {
      const s = standInAddress(n);
      outbound[placeholder] = s;
      restore.push({ surrogate: s, real: getAddress(real.trim()), kind: 'address', placeholder });
      log(`  address  ${placeholder} → ${s}  (real: ${mask(getAddress(real.trim()))})`);
    } else {
      const s = `Value${n}`;
      outbound[placeholder] = s;
      restore.push({ surrogate: s, real, kind: 'text', placeholder });
      log(`  text     ${placeholder} → "${s}"  (real: "${mask(real)}")`);
    }
  }
  return { outbound, restore, bindings };
}

/** "<Placeholder_Number7>" -> "PH_NUMBER_7" (a valid Solidity identifier). */
export function identifierFor(token: string): string {
  const inner = token.slice(1, -1).replace(/^Placeholder_/i, '');
  const m = /^(.*?)(\d+)$/.exec(inner);
  const name = (m ? m[1]! : inner).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'VALUE';
  return `PH_${name}_${m ? m[2] : '0'}`;
}

/** "1,000.5" / "2%" / "1_000" -> "1000.5" / "2" / "1000"; null when it is not a plain number. */
export function numericValue(real: string): string | null {
  const t = real.trim().replace(/[,_\s]/g, '').replace(/%$/, '');
  return /^\d+(\.\d+)?$/.test(t) ? t : null;
}

/** Placeholders -> stand-ins in every string; reports placeholders with no known value. */
export function applyOutbound<T>(value: T, plan: SurrogatePlan, missing: Set<string> = new Set()): { value: T; missing: Set<string> } {
  const realToStandIn = plan.restore.map((r) => [r.real, r.surrogate] as const).sort((a, b) => b[0].length - a[0].length);
  const specSwaps: string[] = [];
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      let s = v.replace(TOKEN, (t) => {
        if (plan.outbound[t] === undefined) missing.add(t);
        return plan.outbound[t] ?? t;
      });
      for (const [real, standIn] of realToStandIn) {
        if (real.length < 2) continue;
        // Case-insensitive, and whole words only where the value starts/ends with a word character ("Al" != "Allow").
        const escaped = real.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`${/^\w/.test(real) ? '(?<![\\w])' : ''}${escaped}${/\w$/.test(real) ? '(?![\\w])' : ''}`, 'gi');
        const next = s.replace(pattern, standIn);
        if (next !== s) {
          specSwaps.push(`${mask(real)} → ${standIn}`);
          s = next;
        }
      }
      return s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const result = { value: walk(value) as T, missing };
  if (specSwaps.length > 0) log(`  spec swap: ${specSwaps.join(', ')}`);
  if (missing.size > 0) log(`  WARNING: ${missing.size} placeholder(s) had no surrogate mapping: ${[...missing].join(', ')}`);
  return result;
}

const solidityString = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n');

const ETH_ADDRESS_RE = /\b0x[a-fA-F0-9]{40}\b/g;
const QUOTED_NAME_RE = /\b(?:named|called|name|symbol)\s+"([^"]{2,40})"/gi;
const PROPER_NAME_RE = /\b([A-Z][a-z]{1,20}(?:\s+[A-Z][a-z]{1,20})+)\b/g;
const KNOWN_NON_NAMES = new Set([
  'OpenZeppelin', 'Smart Contract', 'Token Contract', 'ERC20', 'ERC721', 'ERC1155',
  'Timelock Controller', 'Governor Bravo', 'Access Control',
]);

/**
 * Redacts only Ethereum addresses from free text (and resolves any placeholder values using the plan).
 * Token names, symbols, numeric values, and other non-sensitive placeholder kinds pass through verbatim.
 */
export function redactForLlm(
  text: string,
  placeholderValues: Readonly<Record<string, string>> = {},
  /** Every placeholder -> typed value the firewall stored for this chat: names/addresses in the user's own request. */
  knownValues: Readonly<Record<string, string>> = {},
): { text: string; plan: SurrogatePlan } {
  const t0 = Date.now();
  log(`── redactForLlm ──────────────────────────────`);
  log(`  input: ${text.length} chars, ${Object.keys(placeholderValues).length} placeholder value(s), ${Object.keys(knownValues).length} known value(s)`);

  // Filter out numeric placeholders so values are never redacted (an unclassified plain number is a value too;
  // phone numbers keep their own category and stay redacted).
  const nonNumericValues: Record<string, string> = {};
  const numericSkipped: string[] = [];
  for (const [k, v] of Object.entries({ ...knownValues, ...placeholderValues })) {
    if (!v || v === k) continue;
    const kind = k.slice(1, -1).replace(/\d+$/, '');
    if ((NUMERIC.test(kind) || /unclassified/i.test(kind)) && numericValue(v) !== null) { numericSkipped.push(k); continue; }
    nonNumericValues[k] = v;
  }
  if (numericSkipped.length > 0) log(`  numeric (kept as-is): ${numericSkipped.join(', ')}`);

  log(`  placeholder plan:`);
  const basePlan = planSurrogates(nonNumericValues);
  const outbound: Record<string, string> = { ...basePlan.outbound };
  const restore: { surrogate: string; real: string; kind: 'text' | 'address'; placeholder?: string }[] = [...basePlan.restore];
  let n = restore.length;

  const hasReal = (real: string) => restore.some((r) => r.real.toLowerCase() === real.toLowerCase());

  // Detect raw Ethereum addresses in the text that weren't covered by a placeholder.
  const rawAddresses = [...text.matchAll(ETH_ADDRESS_RE)];
  const newRawAddresses: string[] = [];
  for (const match of rawAddresses) {
    if (!isAddress(match[0], { strict: false })) continue;
    const checksummed = getAddress(match[0]);
    if (!hasReal(checksummed)) {
      n += 1;
      const s = standInAddress(n);
      restore.push({ surrogate: s, real: checksummed, kind: 'address' });
      newRawAddresses.push(`${mask(checksummed)} → ${s}`);
    }
  }
  if (newRawAddresses.length > 0) log(`  raw addresses in text: ${newRawAddresses.join(', ')}`);
  else if (rawAddresses.length > 0) log(`  ${rawAddresses.length} raw address(es) in text — all already covered by placeholder plan`);

  // Detect explicitly named/called entities in quotes (e.g. called "Zephyr Labs Coin").
  for (const match of text.matchAll(QUOTED_NAME_RE)) {
    const name = match[1]?.trim();
    if (name && numericValue(name) === null && !hasReal(name)) {
      n += 1;
      const s = `Value${n}`;
      restore.push({ surrogate: s, real: name, kind: 'text' });
    }
  }

  // Detect unquoted multi-word proper names (e.g. "Meera Kapoor", "Zephyr Labs").
  for (const match of text.matchAll(PROPER_NAME_RE)) {
    const name = match[1]?.trim();
    if (name && !KNOWN_NON_NAMES.has(name) && !hasReal(name)) {
      n += 1;
      const s = `Value${n}`;
      restore.push({ surrogate: s, real: name, kind: 'text' });
    }
  }

  const plan: SurrogatePlan = { outbound, restore, bindings: [] };
  const applied = applyOutbound(text, plan);

  const changed = applied.value !== text;
  log(`  result: ${restore.length} surrogate(s), ${basePlan.bindings.length} numeric binding(s), text ${changed ? 'CHANGED' : 'unchanged'} (${applied.value.length} chars)`);
  if (applied.missing.size > 0) log(`  WARNING: ${applied.missing.size} placeholder(s) had no mapping: ${[...applied.missing].join(', ')}`);
  log(`── done (${Date.now() - t0}ms) ─────────────────────────────`);
  return { text: applied.value, plan };
}

/**
 * Text produced by a contract LLM (e.g. a clarification question) on its way to the wallet agent: each stand-in becomes
 * the placeholder the agent already knows (the user sees the real value after rehydration). A stand-in with no
 * placeholder (found by the heuristics, so the agent saw it as typed) becomes its real value.
 */
export function standInsToPlaceholders(text: string, plan: SurrogatePlan): string {
  let s = text;
  for (const r of [...plan.restore].sort((a, b) => b.surrogate.length - a.surrogate.length)) {
    const target = r.placeholder ?? r.real;
    s = r.kind === 'address'
      ? s.replace(new RegExp(r.surrogate, 'gi'), target)
      : s.replace(new RegExp(`\\b${r.surrogate}\\b`, 'g'), target);
  }
  return s;
}

/** Restores redacted addresses and names in any plain text or JSON structure. */
export function resolveFromPlan<T>(value: T, plan: SurrogatePlan): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      let s = v;
      for (const r of plan.restore) {
        if (r.kind === 'address') {
          s = s.replace(new RegExp(r.surrogate.slice(2), 'gi'), r.real.slice(2));
        } else {
          s = s.replace(new RegExp(`\\b${r.surrogate}\\b`, 'g'), r.real);
        }
      }
      return s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** Puts real values back into generated source: text only inside string literals, addresses only as exact literals. */
export function restoreSource(source: string, plan: SurrogatePlan): string {
  const addressEntries = plan.restore.filter((x) => x.kind === 'address');
  const textEntries = plan.restore.filter((x) => x.kind === 'text').sort((a, b) => b.surrogate.length - a.surrogate.length);
  log(`── restoreSource ─────────────────────────────`);
  log(`  source: ${source.length} chars | ${addressEntries.length} address surrogate(s) to restore, ${textEntries.length} text surrogate(s)`);

  let out = source;
  const restoredAddresses: string[] = [];
  const skippedAddresses: string[] = [];
  for (const r of addressEntries) {
    const before = out;
    out = out.replace(new RegExp(r.surrogate.slice(2), 'gi'), r.real.slice(2));
    if (out !== before) restoredAddresses.push(`${r.surrogate} → ${mask(r.real)}`);
    else skippedAddresses.push(r.surrogate);
  }
  if (restoredAddresses.length > 0) log(`  addresses restored: ${restoredAddresses.join(', ')}`);
  if (skippedAddresses.length > 0) log(`  addresses NOT found in source (stand-in never appeared): ${skippedAddresses.join(', ')}`);

  if (textEntries.length === 0) {
    log(`  no text surrogates — done`);
    return out;
  }
  let textRestored = 0;
  // Only inside "..." literals (comments and code keep the stand-in, so a value can never inject code).
  out = out.replace(/"(?:\\.|[^"\\\n])*"/g, (lit) => {
    let body = lit.slice(1, -1);
    for (const r of textEntries) {
      body = body.replace(new RegExp(`\\b${r.surrogate}\\b`, 'g'), () => { textRestored += 1; return solidityString(r.real); });
    }
    return `"${body}"`;
  });
  const textSkipped = textEntries.length - (textRestored > 0 ? textRestored : 0);
  log(`  text surrogates restored in string literals: ${textRestored} (${textSkipped} not found in any literal)`);
  log(`── done ──────────────────────────────────────`);
  return out;
}
