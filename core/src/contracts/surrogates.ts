// surrogates.ts
// Private values never reach the custom-contract (RAG) service or its LLM. Each firewall placeholder is replaced by a
// NEUTRAL STAND-IN before the request leaves this process; the real value is put back into the returned Solidity here,
// locally, before it is recompiled:
//   - text (names, symbols, contacts...)  -> "Value1", "Value2"...; restored ONLY inside string literals, escaped, so a
//                                            real value can never become code;
//   - addresses                           -> fixed stand-in addresses; restored only where that exact literal appears;
//   - numbers (amounts, percents, times)  -> stay PLACEHOLDERS in all text (so no LLM sees them). The generator writes
//                                            them in code as an identifier (PH_NUMBER_7); the real value travels in a
//                                            separate "bindings" field to OUR RAG service only, which substitutes it
//                                            when compiling/testing and never puts it in a prompt.
// Any real value that would still leave (e.g. inside a resolved spec) is replaced by its stand-in too.

import { getAddress, isAddress } from 'viem';

const TOKEN = /<[A-Za-z_]+\d+>/g;
const NUMERIC = /number|amount|percent|duration|date|time|count|quantity/i;

export interface SurrogatePlan {
  /** placeholder -> stand-in (what the RAG service sees) */
  readonly outbound: Readonly<Record<string, string>>;
  /** Numbers: placeholder -> Solidity identifier + real value (for the RAG service's compiler/tests, never prompts). */
  readonly bindings: readonly { readonly token: string; readonly identifier: string; readonly value: string }[];
  /** stand-in -> real value + how it may be restored */
  readonly restore: readonly { readonly surrogate: string; readonly real: string; readonly kind: 'text' | 'address' }[];
}

const standInAddress = (i: number) => getAddress(`0x${'0'.repeat(32)}5afe${i.toString(16).padStart(4, '0')}`);

/** Stand-ins for every placeholder in `values` (placeholder -> real value from the reference gate). */
export function planSurrogates(values: Readonly<Record<string, string>>): SurrogatePlan {
  const outbound: Record<string, string> = {};
  const restore: { surrogate: string; real: string; kind: 'text' | 'address' }[] = [];
  const bindings: { token: string; identifier: string; value: string }[] = [];
  let n = 0;
  for (const [placeholder, real] of Object.entries(values)) {
    const kind = placeholder.slice(1, -1).replace(/\d+$/, '');
    const number = numericValue(real);
    if (NUMERIC.test(kind) && number !== null) {
      outbound[placeholder] = placeholder; // unchanged in all text: no LLM ever sees the value
      bindings.push({ token: placeholder, identifier: identifierFor(placeholder), value: number });
      continue;
    }
    n += 1;
    if (isAddress(real.trim(), { strict: false })) {
      const s = standInAddress(n);
      outbound[placeholder] = s;
      restore.push({ surrogate: s, real: getAddress(real.trim()), kind: 'address' });
    } else {
      const s = `Value${n}`;
      outbound[placeholder] = s;
      restore.push({ surrogate: s, real, kind: 'text' });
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
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      let s = v.replace(TOKEN, (t) => { if (plan.outbound[t] === undefined) missing.add(t); return plan.outbound[t] ?? t; });
      // Real values already resolved into the input (e.g. the tool's spec) are swapped for stand-ins as well.
      for (const [real, standIn] of realToStandIn) if (real.length >= 2) s = s.split(real).join(standIn);
      return s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(value) as T, missing };
}

const solidityString = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n');

/** Puts real values back into generated source: text only inside string literals, addresses only as exact literals. */
export function restoreSource(source: string, plan: SurrogatePlan): string {
  let out = source;
  for (const r of plan.restore.filter((x) => x.kind === 'address')) {
    out = out.replace(new RegExp(r.surrogate.slice(2), 'gi'), r.real.slice(2));
  }
  const text = plan.restore.filter((x) => x.kind === 'text').sort((a, b) => b.surrogate.length - a.surrogate.length);
  if (text.length === 0) return out;
  // Only inside "..." literals (comments and code keep the stand-in, so a value can never inject code).
  return out.replace(/"(?:\\.|[^"\\\n])*"/g, (lit) => {
    let body = lit.slice(1, -1);
    for (const r of text) body = body.replace(new RegExp(`\\b${r.surrogate}\\b`, 'g'), () => solidityString(r.real));
    return `"${body}"`;
  });
}
