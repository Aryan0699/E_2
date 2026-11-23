// reference-gate.ts
// The model only ever sees placeholders: <Placeholder_Public_address1> from the input firewall, or
// <Resolved1> from the resolve step. Tools need real values. This gate sits on every tool
// call the agent makes:
//
//   args in:   <Placeholder_Public_address1> → resolve (records a row in tool_resolutions) → real value
//   output:    real values this chat knows → their placeholders again, before the model reads it
//
// Scope is always the chat's owner and chat session, from the verified host, never the model.

import type { MappingFilter, MappingRow, ResolutionFilter, ResolutionRow, ResolutionScope } from '../repositories/vault/index.js';
import type { ResolveResponse } from '../tools/resolve_tool/src/types.js';
import { PLACEHOLDER_PREFIX, type Category } from '../tools/resolve_tool/src/types.js';
import type { ReferenceGate } from './agent-runtime.js';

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

export function createReferenceGate(deps: { vault: ReferenceVault; resolver: Resolver }): ReferenceGate {
  const { vault, resolver } = deps;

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
      for (const token of tokens) {
        const [, prefix] = /^<([A-Za-z_]+?)[1-9]\d*>$/.exec(token)!;
        if (prefix === 'Resolved') {
          resolvedName.set(token, token);
          continue;
        }
        const tag = CATEGORY_BY_PREFIX.get(prefix!);
        if (!tag) continue; // not a placeholder we know; leave the text alone
        const res = await resolver.call({ placeholder: token, tag }, context);
        if (res.status !== 'SUCCESS' || !res.resolvedPlaceholder) {
          const reason = res.unresolvedReason ?? res.errorCode ?? 'UNRESOLVED';
          return fail('REFERENCE_NOT_RESOLVED', `${token} could not be resolved (${reason}).`);
        }
        resolvedName.set(token, res.resolvedPlaceholder);
      }
      if (resolvedName.size === 0) return { ok: true, args };

      // <ResolvedN> → real value, scoped to this user + chat.
      const rows = vault.findResolutions(context, [...new Set(resolvedName.values())]);
      const valueOf = new Map(rows.map((row) => [row.resolved_placeholder, row.resolved_value]));
      for (const [token, name] of resolvedName) {
        if (!valueOf.has(name)) return fail('REFERENCE_NOT_FOUND', `${token} is not a known reference in this chat.`);
      }
      const realArgs = replaceStrings(args, (s) =>
        s.replace(TOKEN, (token) => {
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

