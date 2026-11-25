import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SOURCES, type Category, type MappingRow, type ResolutionScope } from './repositories/vault/index.js';

/**
 * Reference resolver: turns the agent's placeholder-only transfer request into
 * an exact ExecutionIntent, using values the resolve tool stored in the vault.
 */

export type Address = `0x${string}`;

export type ReferenceResolverErrorCode =
  | 'INVALID_CONTEXT'
  | 'INVALID_REQUEST'
  | 'REFERENCE_LOOKUP_FAILED'
  | 'CHAIN_MISMATCH'
  | 'REFERENCE_NOT_FOUND'
  | 'REFERENCE_AMBIGUOUS'
  | 'REFERENCE_CATEGORY_MISMATCH'
  | 'RESOLVED_VALUE_INVALID'
  | 'RECIPIENT_ZERO_ADDRESS'
  | 'TOKEN_NOT_SUPPORTED'
  | 'AMOUNT_INVALID'
  | 'AMOUNT_PRECISION_EXCEEDED'
  | 'AMOUNT_NOT_POSITIVE'
  | 'AMOUNT_OUT_OF_RANGE';

export class ReferenceResolverError extends Error {
  constructor(readonly code: ReferenceResolverErrorCode, options?: { cause?: unknown }) {
    super(code, options);
    this.name = 'ReferenceResolverError';
  }
}

/** chainId -> UPPERCASE symbol -> token. Trusted config, never agent input. */
export type TokenConfig = Readonly<Record<number, Readonly<Record<string, { address: Address; decimals: number }>>>>;

/** Read access to the unified placeholder vault; VaultRepository satisfies this. */
export interface ResolutionLookup {
  findMappingsByName(scope: ResolutionScope, names: readonly string[]): readonly MappingRow[] | Promise<readonly MappingRow[]>;
}

export type ExecutionStep =
  | { kind: 'native_transfer'; to: Address; value: string; data: '0x' }
  | { kind: 'erc20_transfer'; to: Address; value: '0'; data: string };

/** Mirrors execution-intent.schema.json v1. */
export interface ExecutionIntent {
  version: '1';
  requestId: string;
  chainId: number;
  account: ResolutionContext['account'];
  steps: ExecutionStep[];
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
// Only saved references are accepted; raw addresses and amounts cannot bypass lookup.
const reference = z.string().regex(/^<(?:Placeholder_(?:Public_address|Number)|Resolved)[1-9]\d{0,8}>$/);

const requestSchema = z.strictObject({
  chainId: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
  steps: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('native_transfer'), to: reference, amount: reference }),
        z.strictObject({ kind: z.literal('erc20_transfer'), token: z.string().regex(/^[A-Za-z0-9.$_+-]{1,11}$/), to: reference, amount: reference }),
      ]),
    )
    .min(1)
    .max(10),
});

/** Identity of the caller. Filled from the verified session (auth), never from agent output. */
const contextSchema = z.strictObject({
  userId: z.string().trim().min(1).max(1024),
  sessionId: z.string().trim().min(1).max(1024),
  chainId: z.int().min(1).max(Number.MAX_SAFE_INTEGER), // chain the user signed in on
  source: z.enum(SOURCES), // origin of the data the references came from
  account: z.strictObject({
    type: z.enum(['eoa', 'simple', 'kernel']),
    address: z.string().regex(ADDRESS).transform((a) => a.toLowerCase() as Address),
  }),
});

export type ResolutionContext = z.infer<typeof contextSchema>;
type Step = z.infer<typeof requestSchema>['steps'][number];

const RECIPIENT_CATEGORIES: ReadonlySet<Category> = new Set(['ethereum_name', 'contact_name', 'public_address']);
const AMOUNT_CATEGORIES: ReadonlySet<Category> = new Set(['number']);
const MAX_UINT256 = 2n ** 256n - 1n;

export class ReferenceResolver {
  constructor(
    private readonly lookup: ResolutionLookup,
    private readonly tokens: TokenConfig,
  ) {}

  async resolve(request: unknown, context: unknown): Promise<ExecutionIntent> {
    const ctx = parse(contextSchema, context, 'INVALID_CONTEXT');
    const { chainId, steps } = parse(requestSchema, request, 'INVALID_REQUEST');
    if (chainId !== ctx.chainId) throw new ReferenceResolverError('CHAIN_MISMATCH');

    const names = [...new Set(steps.flatMap((s) => [s.to, s.amount]))];
    let rows: readonly MappingRow[];
    try {
      rows = await this.lookup.findMappingsByName({ userId: ctx.userId, sessionId: ctx.sessionId, source: ctx.source }, names);
    } catch (cause) {
      throw new ReferenceResolverError('REFERENCE_LOOKUP_FAILED', { cause });
    }
    const resolved = new Map<string, MappingRow>();
    for (const row of rows) {
      // One placeholder must mean exactly one value; never guess between two.
      if (resolved.has(row.placeholder_name)) throw new ReferenceResolverError('REFERENCE_AMBIGUOUS');
      resolved.set(row.placeholder_name, row);
    }

    const built = steps.map((step) => this.#buildStep(chainId, step, resolved));
    return {
      version: '1',
      requestId: requestIdFor(ctx, chainId, built),
      chainId,
      account: ctx.account,
      steps: built,
    };
  }

  #buildStep(chainId: number, step: Step, resolved: ReadonlyMap<string, MappingRow>): ExecutionStep {
    const recipient = toRecipient(pick(resolved, step.to, RECIPIENT_CATEGORIES).placeholder_value);
    const amount = pick(resolved, step.amount, AMOUNT_CATEGORIES).placeholder_value;

    if (step.kind === 'native_transfer') {
      return { kind: 'native_transfer', to: recipient, value: toBaseUnits(amount, 18).toString(), data: '0x' };
    }

    const token = this.tokens[chainId]?.[step.token.toUpperCase()];
    if (!token) throw new ReferenceResolverError('TOKEN_NOT_SUPPORTED');
    // transfer(address,uint256): selector + two 32-byte words.
    const data = `0xa9059cbb${recipient.slice(2).padStart(64, '0')}${toBaseUnits(amount, token.decimals).toString(16).padStart(64, '0')}`;
    return { kind: 'erc20_transfer', to: token.address.toLowerCase() as Address, value: '0', data };
  }
}

/** "1.5" with 6 decimals -> 1500000n. String/bigint math only; rejects precision the token can't hold. */
export function toBaseUnits(amount: string, decimals: number): bigint {
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(amount);
  if (!match) throw new ReferenceResolverError('AMOUNT_INVALID');
  const fraction = (match[2] ?? '').replace(/0+$/, '');
  if (fraction.length > decimals) throw new ReferenceResolverError('AMOUNT_PRECISION_EXCEEDED');
  const units = BigInt(match[1]! + fraction.padEnd(decimals, '0'));
  if (units === 0n) throw new ReferenceResolverError('AMOUNT_NOT_POSITIVE');
  if (units > MAX_UINT256) throw new ReferenceResolverError('AMOUNT_OUT_OF_RANGE');
  return units;
}

/**
 * Same session + same exact transaction => same id, so a retried request is
 * recognisable as a duplicate. UUIDv8 built from a SHA-256 of those fields.
 */
function requestIdFor(ctx: ResolutionContext, chainId: number, steps: ExecutionStep[]): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([ctx.userId, ctx.sessionId, ctx.source, ctx.account, chainId, steps]))
    .digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function parse<T extends z.ZodType>(schema: T, value: unknown, code: ReferenceResolverErrorCode): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ReferenceResolverError(code, { cause: result.error });
  return result.data;
}

/** Not found means never resolved, or it belongs to another user/session/source. */
function pick(resolved: ReadonlyMap<string, MappingRow>, name: string, allowed: ReadonlySet<Category>): MappingRow {
  const row = resolved.get(name);
  if (!row) throw new ReferenceResolverError('REFERENCE_NOT_FOUND');
  if (!allowed.has(row.tag)) throw new ReferenceResolverError('REFERENCE_CATEGORY_MISMATCH');
  return row;
}

function toRecipient(value: string): Address {
  if (!ADDRESS.test(value)) throw new ReferenceResolverError('RESOLVED_VALUE_INVALID');
  if (/^0x0{40}$/.test(value)) throw new ReferenceResolverError('RECIPIENT_ZERO_ADDRESS');
  return value.toLowerCase() as Address;
}
