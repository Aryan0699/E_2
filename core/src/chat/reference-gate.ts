// reference-gate.ts
// The model only ever sees placeholders: <Placeholder_Public_address1> from the input firewall,
// <Resolved1> from the resolve step, or <Placeholder_NumberN> results of reference_calculator
// (looked up in calculator_references). Tools need real values. This gate sits on every tool
// call the agent makes:
//
//   args in:   <Placeholder_Public_address1> → resolve (records a row in tool_resolutions) → real value
//   output:    real values this chat knows → their placeholders again, before the model reads it
//
// Scope is always the chat's owner and chat session, from the verified host, never the model.

import type { MappingFilter, MappingRow, ResolutionFilter, ResolutionRow, ResolutionScope } from '../repositories/vault/index.js';
import type { ResolveResponse } from '../tools/resolve_tool/src/types.js';
import { PLACEHOLDER_PREFIX, type Category } from '../tools/resolve_tool/src/types.js';
import type { ChatScope, ReferenceGate } from './agent-runtime.js';

/** Vault reads the gate needs; VaultRepository satisfies it. */
export interface ReferenceVault {
  findResolutions(scope: ResolutionScope, names: readonly string[]): readonly ResolutionRow[];
  listMappings(filter: MappingFilter): MappingRow[];
  listResolutions(filter: ResolutionFilter): ResolutionRow[];
}

/** The resolve step (ResolveTool over VaultResolveStore in production). */
export interface Resolver {
  call(args: { placeholder: string; tag: Category }, context: { userId: string; sessionId: string; source: 'USER' }): Promise<ResolveResponse>;
}

const TOKEN = /<([A-Za-z_]+?)([1-9]\d{0,8})>/g;
const CATEGORY_BY_PREFIX = new Map<string, Category>(
  (Object.entries(PLACEHOLDER_PREFIX) as [Category, string][]).map(([category, prefix]) => [prefix, category]),
);
/** Values this short (or numbers) would mask unrelated text, e.g. every "5" in a tool's output. */
const MIN_MASK_LENGTH = 6;
const MAX_ROWS = 10_000;

type Failure = { ok: false; code: string; message: string };

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) collectStrings(v, out);
}

function replaceStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => replaceStrings(v, fn));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceStrings(v, fn)]));
  }
  return value;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * reference_calculator results (calculator_references in app.db). They are named like firewall number
 * placeholders (<Placeholder_Number7>) from the same vault counter, so a name is never both; the gate
 * checks here first so tools can take a calculator result as an argument.
 */
export interface CalcResultLookup {
  find(scope: ChatScope, name: string): number | undefined;
}

/**
 * A calculator result as a tool argument: a plain decimal string that amount parsers
 * (parseEther, parseUnits, Number) all read the same way.
 * - Float noise from binary arithmetic is rounded off at 15 significant digits, the most a
 *   double holds exactly: 0.1 + 0.2 → "0.3", not "0.30000000000000004". Integers carry no
 *   noise and are never rounded (2^53 stays 9007199254740992).
 * - Never exponent notation: 1e21 → "1000000000000000000000", 1e-7 → "0.0000001".
 * - -0 → "0". Returns null for NaN/Infinity, which is never a usable value.
 */
export function formatCalcArg(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  const rounded = Number.isInteger(value) ? value : Number(value.toPrecision(15));
  if (rounded === 0) return '0';
  return rounded.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 100 });
}

export function createReferenceGate(deps: {
  vault: ReferenceVault;
  resolver: Resolver;
  calcResults?: CalcResultLookup;
}): ReferenceGate {
  const { vault, resolver, calcResults } = deps;

  return {
    async resolveArgs(args, scope) {
      if (!args) return { ok: true, args };
      const strings: string[] = [];
      collectStrings(args, strings);
      const tokens = new Set(strings.flatMap((s) => [...s.matchAll(TOKEN)].map((m) => m[0])));
      if (tokens.size === 0) return { ok: true, args };

      const context = { userId: scope.userId, sessionId: scope.chatSessionId, source: 'USER' as const };
      // Firewall placeholder → <ResolvedN>, via the resolve step (idempotent; writes tool_resolutions).
      const resolvedName = new Map<string, string>();
      // Calculator result → its value directly (app.db; no resolve step, no tool_resolutions row).
      const calcValue = new Map<string, string>();
      for (const token of tokens) {
        const [, prefix] = /^<([A-Za-z_]+?)[1-9]\d*>$/.exec(token)!;
        if (prefix === 'Resolved') {
          resolvedName.set(token, token);
          continue;
        }
        const tag = CATEGORY_BY_PREFIX.get(prefix!);
        if (!tag) continue; // not a placeholder we know; leave the text alone
        if (tag === 'number' && calcResults) {
          const saved = calcResults.find(scope, token);
          if (saved !== undefined) {
            const arg = formatCalcArg(saved);
            if (arg === null) return fail('REFERENCE_DATA_INVALID', `${token} does not hold a usable number.`);
            calcValue.set(token, arg);
            continue;
          }
        }
        const res = await resolver.call({ placeholder: token, tag }, context);
        if (res.status !== 'SUCCESS' || !res.resolvedPlaceholder) {
          const reason = res.unresolvedReason ?? res.errorCode ?? 'UNRESOLVED';
          return fail('REFERENCE_NOT_RESOLVED', `${token} could not be resolved (${reason}).`);
        }
        resolvedName.set(token, res.resolvedPlaceholder);
      }
      if (resolvedName.size === 0 && calcValue.size === 0) return { ok: true, args };

      // <ResolvedN> → real value, scoped to this user + chat.
      const rows = resolvedName.size > 0 ? vault.findResolutions(context, [...new Set(resolvedName.values())]) : [];
      const valueOf = new Map(rows.map((row) => [row.resolved_placeholder, row.resolved_value]));
      for (const [token, name] of resolvedName) {
        if (!valueOf.has(name)) return fail('REFERENCE_NOT_FOUND', `${token} is not a known reference in this chat.`);
      }
      const realArgs = replaceStrings(args, (s) =>
        s.replace(TOKEN, (token) => {
          const saved = calcValue.get(token);
          if (saved !== undefined) return saved;
          const name = resolvedName.get(token);
          return name ? valueOf.get(name)! : token;
        }),
      ) as Record<string, unknown>;
      return { ok: true, args: realArgs };
    },

    async maskOutput(text, scope) {
      const filter = { userId: scope.userId, sessionId: scope.chatSessionId, limit: MAX_ROWS };
      // value (as seen in tool output) → placeholder the model already knows.
      const placeholderOf = new Map<string, string>();
      for (const row of vault.listMappings(filter)) {
        if (row.source === 'USER' && row.tag !== 'number') placeholderOf.set(row.placeholder_value.toLowerCase(), row.placeholder_name);
      }
      for (const row of vault.listResolutions(filter)) {
        // e.g. alice.eth's address → <Placeholder_Eth_name1>, so the model can keep referring to it.
        if (row.source === 'USER' && row.tag !== 'number') placeholderOf.set(row.resolved_value.toLowerCase(), row.source_placeholder);
      }
      const values = [...placeholderOf.keys()].filter((v) => v.length >= MIN_MASK_LENGTH).sort((a, b) => b.length - a.length);
      if (values.length === 0) return text;
      // Case-insensitive: addresses come back checksummed or lowercased.
      const pattern = new RegExp(values.map(escapeRegExp).join('|'), 'gi');
      return text.replace(pattern, (match) => placeholderOf.get(match.toLowerCase()) ?? match);
    },
  };
}

function fail(code: string, message: string): Failure {
  return { ok: false, code, message };
}

