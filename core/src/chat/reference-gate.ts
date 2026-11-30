// reference-gate.ts
// The model sees placeholders from the firewall, phonebook resolve tool, and calculator.
// This gate replaces saved placeholders with real values in tool arguments and masks
// known values in tool output before the model reads it.
//
// Scope is always the chat's owner and chat session, from the verified host, never the model.

import type { MappingFilter, MappingRow, ResolutionScope } from '../repositories/vault/index.js';
import { LITERAL_FIELDS } from '../contracts/catalog.js';
import type { ChatScope, ReferenceGate } from './agent-runtime.js';

/** Vault reads the gate needs; VaultRepository satisfies it. */
export interface ReferenceVault {
  findMappingsByName(scope: ResolutionScope, names: readonly string[]): readonly MappingRow[];
  listMappings(filter: MappingFilter): MappingRow[];
}

const TOKEN = /<([A-Za-z_]+?)([1-9]\d{0,8})>/g;
const KNOWN_REFERENCE = /^<(?:Placeholder_(?:Eth_name|Contact_name|Phone_number|Email_id|Public_address|Transaction_hash|Number)|Resolved)[1-9]\d*>$/;
/** Values this short (or numbers) would mask unrelated text, e.g. every "5" in a tool's output. */
const MIN_MASK_LENGTH = 6;
const MIN_WORD_MASK_LENGTH = 3;
const MAX_ROWS = 10_000;
const ADDRESS = /^0x[0-9a-f]{40}$/;

type Failure = { ok: false; code: string; message: string };

function fail(code: string, message: string): Failure {
  return { ok: false, code, message };
}

function replaceStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => replaceStrings(v, fn));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = replaceStrings(v, fn);
    return out;
  }
  return value;
}

/** Placeholders that are identities, never text: they must not become a token name. */
const NEVER_LITERAL: ReadonlySet<string> = new Set(['public_address', 'transaction_hash', 'email_id', 'phone_number']);

function getPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((v, key) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined), value);
}

function setPath(value: Record<string, unknown>, path: string, next: string): Record<string, unknown> {
  const [head = '', ...rest] = path.split('.');
  const child = value[head];
  return {
    ...value,
    [head]: rest.length === 0 ? next : setPath((child && typeof child === 'object' ? child : {}) as Record<string, unknown>, rest.join('.'), next),
  };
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
 * - Exponential notation ("1e+21") is expanded to plain digits so parseUnits doesn't reject it.
 * - NaN / ±Infinity cannot be passed as an argument; returns null so the caller fails cleanly.
 */
export function formatCalcArg(n: number): string | null {
  if (!Number.isFinite(n)) return null;
  if (Number.isInteger(n)) return n.toLocaleString('fullwide', { useGrouping: false });
  const rounded = Number(n.toPrecision(15));
  const s = String(rounded);
  if (!s.includes('e') && !s.includes('E')) return s;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
  if (!match) return s;
  const [, sign, intPart = '', fracPart = '', expStr] = match;
  const exp = Number(expStr);
  const digits = intPart + fracPart;
  if (exp > 0) {
    const zeroes = exp - fracPart.length;
    return zeroes >= 0
      ? `${sign}${digits}${'0'.repeat(zeroes)}`
      : `${sign}${digits.slice(0, intPart.length + exp)}.${digits.slice(intPart.length + exp)}`;
  }
  const zeroes = -exp - intPart.length;
  return zeroes >= 0
    ? `${sign}0.${'0'.repeat(zeroes)}${digits}`
    : `${sign}${digits.slice(0, intPart.length + exp)}.${digits.slice(intPart.length + exp)}`;
}

export function createReferenceGate(deps: { vault: ReferenceVault; calcResults?: CalcResultLookup }): ReferenceGate {
  const { vault, calcResults } = deps;
  return {
    async resolveArgs(rawArgs: Record<string, unknown> | null, scope: ChatScope, toolName?: string) {
      if (!rawArgs) return { ok: true, args: rawArgs };
      let args: Record<string, unknown> = rawArgs;
      // Literal text fields (a contract's name/symbol): a placeholder becomes the exact words the user typed,
      // never an identity lookup. Without those words saved, the user is asked to type the name again.
      for (const path of (toolName ? LITERAL_FIELDS[toolName] : undefined) ?? []) {
        const text = getPath(args, path);
        if (typeof text !== 'string') continue;
        const names = [...new Set([...text.matchAll(TOKEN)].map((m) => m[0]))];
        if (names.length === 0) continue;
        const literalRows = vault.findMappingsByName({ userId: scope.userId, sessionId: scope.chatSessionId, source: 'USER' }, names);
        const byName = new Map(literalRows.map((row) => [row.placeholder_name, row]));
        for (const name of names) {
          const row = byName.get(name);
          if (row && NEVER_LITERAL.has(row.tag)) {
            return fail('LITERAL_FIELD_REJECTED', 'An address, email, phone number or transaction hash cannot be used as a contract name or symbol.');
          }
          if (!row?.display_value) return fail('LITERAL_VALUE_UNAVAILABLE', `${name} cannot be used as text here; ask the user to type the name again.`);
        }
        args = setPath(args, path, text.replace(TOKEN, (token) => byName.get(token)?.display_value ?? token));
      }
      const tokens = new Set<string>();
      replaceStrings(args, (s) => {
        for (const [token] of s.matchAll(TOKEN)) tokens.add(token);
        return s;
      });
      if (tokens.size === 0) return { ok: true, args };

      const context = { userId: scope.userId, sessionId: scope.chatSessionId, source: 'USER' as const };
      const calcValue = new Map<string, string>();
      for (const token of tokens) {
        if (!KNOWN_REFERENCE.test(token)) continue;
        if (token.startsWith('<Placeholder_Number') && calcResults) {
          const saved = calcResults.find(scope, token);
          if (saved !== undefined) {
            const arg = formatCalcArg(saved);
            if (arg === null) return fail('REFERENCE_DATA_INVALID', `${token} does not hold a usable number.`);
            calcValue.set(token, arg);
            continue;
          }
        }
      }
      const vaultNames = [...tokens].filter((token) => KNOWN_REFERENCE.test(token) && !calcValue.has(token));
      const rows = vaultNames.length ? vault.findMappingsByName(context, vaultNames) : [];
      // Contract tools take no contact as an address: a name in their text fields (description, quotes, requirements)
      // is the user's own wording, e.g. what a DAO is called. It must never send the model to the phonebook.
      const proseTool = toolName !== undefined && toolName in LITERAL_FIELDS;
      const words = new Map<string, string>();
      const valueOf = new Map(rows.map((row) => [row.placeholder_name, row.placeholder_value]));
      for (const token of vaultNames) {
        if (!valueOf.has(token)) return fail('REFERENCE_NOT_FOUND', `${token} is not a known reference in this chat.`);
        const row = rows.find((candidate) => candidate.placeholder_name === token);
        if (row?.tag === 'contact_name') {
          if (!proseTool) return fail('CONTACT_NEEDS_RESOLUTION', `${token} is a contact name. Call resolve to look it up in the phonebook first.`);
          if (!row.display_value) return fail('LITERAL_VALUE_UNAVAILABLE', `${token} cannot be used as text here; ask the user to type the name again.`);
          words.set(token, row.display_value);
        }
      }
      const realArgs = replaceStrings(args, (s) =>
        s.replace(TOKEN, (token) => {
          const saved = calcValue.get(token);
          if (saved !== undefined) return saved;
          return words.get(token) ?? valueOf.get(token) ?? token;
        }),
      ) as Record<string, unknown>;
      return { ok: true, args: realArgs };
    },

    async maskOutput(text: string, scope: ChatScope): Promise<string> {
      if (!text) return text;
      const placeholderOf = new Map<string, string>();
      const filter: MappingFilter = { userId: scope.userId, sessionId: scope.chatSessionId, limit: MAX_ROWS };
      for (const row of vault.listMappings(filter)) {
        if (row.source === 'USER' && row.tag !== 'number') placeholderOf.set(row.placeholder_value.toLowerCase(), row.placeholder_name);
      }
      // Addresses also appear without their own 0x: 32-byte padded log topics, storage words and
      // ABI calldata words (24 zero hex, then the 40 hex address). Mask the bare 40 hex when it is
      // left-padded like that or stands alone; anywhere else it is part of an unrelated hex value.
      const bare = new Map<string, string>();
      for (const [value, name] of placeholderOf) if (ADDRESS.test(value)) bare.set(value.slice(2), name);
      const values = [...placeholderOf.keys()].filter((v) => v.length >= MIN_MASK_LENGTH);
      // REDACTION (disabled for now): short private values (e.g. a 4-letter name) masked as whole words too.
      // Re-enable by using `short` instead of [] below.
      // const short = [...placeholderOf.keys()].filter((v) => v.length >= MIN_WORD_MASK_LENGTH && v.length < MIN_MASK_LENGTH);
      const short: string[] = [];
      void MIN_WORD_MASK_LENGTH;
      const alternatives = [
        ...values.map((v) => ({ v, src: escapeRegExp(v) })),
        ...short.map((v) => ({ v, src: `(?<![\\p{L}\\p{N}_])${escapeRegExp(v)}(?![\\p{L}\\p{N}_])` })),
        ...[...bare.keys()].map((v) => ({ v, src: `(?<=0{24})${v}|(?<![0-9a-f])${v}(?![0-9a-f])` })),
      ].sort((a, b) => b.v.length - a.v.length);
      if (alternatives.length === 0) return text;
      // Case-insensitive: addresses come back checksummed or lowercased.
      const pattern = new RegExp(alternatives.map((a) => a.src).join('|'), 'giu');
      return text.replace(pattern, (match) => {
        const key = match.toLowerCase();
        return placeholderOf.get(key) ?? bare.get(key) ?? match;
      });
    },
  };
}