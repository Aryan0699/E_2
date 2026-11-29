// reference-gate.ts
// The model sees placeholders from the firewall, phonebook resolve tool, and calculator.
// This gate replaces saved placeholders with real values in tool arguments and masks
// known values in tool output before the model reads it.
//
// Scope is always the chat's owner and chat session, from the verified host, never the model.

import type { MappingFilter, MappingRow, ResolutionScope } from '../repositories/vault/index.js';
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
  const [, sign, intPart, fracPart = '', expStr] = match;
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
    async resolveArgs(args: Record<string, unknown> | null, scope: ChatScope, _toolName?: string) {
      if (!args) return { ok: true, args };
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
      const valueOf = new Map(rows.map((row) => [row.placeholder_name, row.placeholder_value]));
      for (const token of vaultNames) {
        if (!valueOf.has(token)) return fail('REFERENCE_NOT_FOUND', `${token} is not a known reference in this chat.`);
        if (rows.find((row) => row.placeholder_name === token)?.tag === 'contact_name') {
          return fail('CONTACT_NEEDS_RESOLUTION', `${token} is a contact name. Call resolve to look it up in the phonebook first.`);
        }
      }
      const realArgs = replaceStrings(args, (s) =>
        s.replace(TOKEN, (token) => {
          const saved = calcValue.get(token);
          if (saved !== undefined) return saved;
          return valueOf.get(token) ?? token;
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
      const alternatives = [
        ...values.map((v) => ({ v, src: escapeRegExp(v) })),
        ...[...bare.keys()].map((v) => ({ v, src: `(?<=0{24})${v}|(?<![0-9a-f])${v}(?![0-9a-f])` })),
      ].sort((a, b) => b.v.length - a.v.length);
      if (alternatives.length === 0) return text;
      // Case-insensitive: addresses come back checksummed or lowercased.
      const pattern = new RegExp(alternatives.map((a) => a.src).join('|'), 'gi');
      return text.replace(pattern, (match) => {
        const key = match.toLowerCase();
        return placeholderOf.get(key) ?? bare.get(key) ?? match;
      });
    },
  };
}