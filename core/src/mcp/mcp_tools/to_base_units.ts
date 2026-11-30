import { createPublicClient, http, parseAbi, type Address, type PublicClient } from 'viem';
import { z } from 'zod';
import type { ChatScope, ReferenceGate } from '../../chat/agent-runtime.js';
import type { ReferenceOrigin } from '../../transactions/intent-review.js';
import { referencesIn } from '../../transactions/intent-review.js';
import { decimalRational, exactArithmetic, rationalToBaseUnits } from '../../math/exact-arithmetic.js';
import { TOKENS, lookupToken } from './lookup_token.js';
import { currentCallHost } from '../host_context.js';
import type { ToolContext } from '../define_tool.js';
import { ToolError, invalidInput, throwIfAborted } from '../utils/errors.js';

const REF = /^<Placeholder_Number[1-9]\d*>$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const ToBaseUnitsSchema = z
  .object({
    amount: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .describe(
        'Amount in whole-token decimal units, as an exact decimal string or <Placeholder_NumberN>. Use the original user amount reference; never multiply it by decimals in the floating-point calculator.',
      ),
    asset: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .describe(
        'ETH for native wei, a registered token symbol, or a verified ERC-20 contract address/public-address reference. Do not pass token decimals.',
      ),
    chainId: z
      .union([z.number().int().positive().safe(), z.string().regex(REF)])
      .optional()
      .describe('Defaults to the host chain. Token decimals are selected for this network.'),
  })
  .strict();
export type ToBaseUnitsInput = z.infer<typeof ToBaseUnitsSchema>;
export interface ConversionAsset {
  readonly kind: 'native' | 'erc20';
  readonly chainId: number;
  readonly decimals: number;
  readonly decimalsSource: 'native' | 'local_registry' | 'onchain';
  readonly address?: string;
  readonly symbol?: string;
  readonly blockNumber?: string;
}
export interface ToBaseUnitsRuntime {
  readonly gate: Pick<ReferenceGate, 'resolveArgs'>;
  getScope(): ChatScope | undefined;
  getChainId(): number | undefined;
  getRpcUrl(chainId: number): string | undefined;
  getOrigin(scope: ChatScope, ref: string): ReferenceOrigin | undefined;
  saveNumberPlaceholder(scope: ChatScope, value: string): string;
  recordOrigin(scope: ChatScope, origin: ReferenceOrigin): void;
  clientFor?(chainId: number, rpcUrl: string): PublicClient;
}
let runtime: ToBaseUnitsRuntime | undefined;
export function configureToBaseUnitsRuntime(value: ToBaseUnitsRuntime) {
  runtime = value;
}
export function resetToBaseUnitsRuntimeForTests() {
  runtime = undefined;
}
const bad = (message: string) => new ToolError('INVALID_INPUT', message);

export async function toBaseUnits(input: ToBaseUnitsInput, ctx: ToolContext = {}) {
  const parsed = ToBaseUnitsSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  const current = runtime;
  if (!current) throw new ToolError('INTERNAL_ERROR', 'Exact amount conversion is not configured.');
  const host = currentCallHost();
  const scope = host ? { userId: host.userId, chatSessionId: host.chatSessionId } : current.getScope();
  if (!scope) throw new ToolError('INTERNAL_ERROR', 'Exact conversion requires an authenticated chat scope.');
  throwIfAborted(ctx.signal);
  const resolve = async (value: string): Promise<string> => {
    throwIfAborted(ctx.signal);
    let result: Awaited<ReturnType<ReferenceGate['resolveArgs']>>;
    try {
      result = await current.gate.resolveArgs({ value }, scope);
    } catch {
      throw new ToolError('REFERENCE_LOOKUP_FAILED', 'The conversion reference could not be read.');
    }
    if (!result.ok)
      throw new ToolError(
        result.code === 'REFERENCE_NOT_FOUND' ? 'REFERENCE_NOT_FOUND' : 'REFERENCE_LOOKUP_FAILED',
        'The conversion reference is unavailable in this chat.',
      );
    if (typeof result.args?.value !== 'string' || (result.args.value === value && value.startsWith('<')))
      throw new ToolError('REFERENCE_LOOKUP_FAILED', 'The conversion reference could not be resolved.');
    return result.args.value;
  };
  const chainRaw =
    parsed.data.chainId === undefined
      ? (host?.walletChainId ?? current.getChainId())
      : typeof parsed.data.chainId === 'string'
        ? await resolve(parsed.data.chainId)
        : parsed.data.chainId;
  const chainId = typeof chainRaw === 'string' && /^[1-9]\d*$/.test(chainRaw) ? Number(chainRaw) : chainRaw;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0)
    throw bad('A valid network is required for exact conversion.');
  const assetIsReference = parsed.data.asset.startsWith('<');
  if (assetIsReference && !/^<(?:Placeholder_Public_address|Resolved)[1-9]\d*>$/.test(parsed.data.asset))
    throw bad('The asset must use a public-address reference, a registered token symbol or ETH.');
  const assetInput = await resolve(parsed.data.asset);
  if (assetIsReference && !ADDRESS.test(assetInput))
    throw bad('The asset reference does not contain a valid token address.');
  let asset: ConversionAsset;
  if (assetInput.toUpperCase() === 'ETH')
    asset = { kind: 'native', symbol: 'ETH', chainId, decimals: 18, decimalsSource: 'native' };
  else {
    const registered = ADDRESS.test(assetInput)
      ? TOKENS.find((t) => t.chainId === chainId && t.address.toLowerCase() === assetInput.toLowerCase())
      : lookupToken(assetInput, chainId);
    if (registered)
      asset = {
        kind: 'erc20',
        chainId,
        address: registered.address,
        symbol: registered.symbol,
        decimals: registered.decimals,
        decimalsSource: 'local_registry',
      };
    else {
      const url = current.getRpcUrl(chainId);
      if (!url) throw bad('No RPC is configured to verify this token’s decimals.');
      try {
        const client =
          current.clientFor?.(chainId, url) ??
          createPublicClient({ transport: http(url, { timeout: 10_000, retryCount: 0 }) });
        if ((await client.getChainId()) !== chainId) throw new Error('RPC network mismatch');
        const block = await client.getBlockNumber();
        const decimals = await client.readContract({
          address: assetInput as Address,
          abi: parseAbi(['function decimals() view returns (uint8)']),
          functionName: 'decimals',
          blockNumber: block,
        });
        if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)
          throw new Error('Invalid decimals');
        asset = {
          kind: 'erc20',
          chainId,
          address: assetInput,
          decimals,
          decimalsSource: 'onchain',
          blockNumber: block.toString(),
        };
      } catch {
        throw new ToolError(
          'UPSTREAM_ERROR',
          'Token decimals could not be verified on the requested network. No amount was saved.',
        );
      }
    }
  }
  // Resolve calculator derivations from source decimals, never their rounded saved intermediate.
  const expandedCache = new Map<string, string>();
  let visited = 0;
  const expandReference = async (ref: string, seen: Set<string>): Promise<string> => {
    if (expandedCache.has(ref)) return expandedCache.get(ref)!;
    if (++visited > 128) throw bad('The amount provenance exceeds resource limits.');
    if (seen.has(ref) || seen.size >= 32)
      throw bad('The amount has cyclic or excessively deep calculation provenance.');
    const storedValue = await resolve(ref); // establish ownership/existence before reading provenance
    let origin: ReferenceOrigin | undefined;
    try {
      origin = current.getOrigin(scope, ref);
    } catch {
      throw new ToolError('REFERENCE_LOOKUP_FAILED', 'The amount provenance could not be read.');
    }
    if (origin?.tool === 'to_base_units')
      throw bad(
        'This reference is already in base units. Pass it directly to the contract parameter; do not convert it again.',
      );
    if (origin?.tool === 'reference_calculator') {
      if (typeof origin.input.expression !== 'string')
        throw bad('The amount has invalid calculation provenance.');
      const next = new Set([...seen, ref]);
      const expression = origin.input.expression;
      if (expression.length > 4096) throw bad('The calculation provenance exceeds resource limits.');
      const values = new Map<string, string>();
      for (const child of referencesIn(expression)) {
        if (!REF.test(child)) throw bad('Only numeric references can be used in amount arithmetic.');
        values.set(child, await expandReference(child, next));
      }
      const expanded = expression.replace(
        /<Placeholder_Number[1-9]\d*>/g,
        (child) => `(${values.get(child)!})`,
      );
      if (expanded.length > 16_384) throw bad('The calculation provenance exceeds resource limits.');
      expandedCache.set(ref, expanded);
      return expanded;
    }
    // Validate before using a resolved string as arithmetic syntax.
    const value = storedValue;
    try {
      decimalRational(value);
    } catch {
      throw new ToolError(
        'REFERENCE_DATA_INVALID',
        'The amount reference does not contain an exact decimal number.',
      );
    }
    const expanded = value.trim().replaceAll(',', '');
    expandedCache.set(ref, expanded);
    return expanded;
  };
  let value: string;
  try {
    const amount = REF.test(parsed.data.amount)
      ? exactArithmetic(await expandReference(parsed.data.amount, new Set()))
      : decimalRational(parsed.data.amount);
    value = rationalToBaseUnits(amount, asset.decimals).toString();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw bad(
      'The amount must be non-negative, fit uint256 and be exactly representable at the asset precision. Use a decimal amount/reference or supported arithmetic provenance; rounding is never applied.',
    );
  }
  throwIfAborted(ctx.signal);
  try {
    const reference = current.saveNumberPlaceholder(scope, value);
    const origin: ReferenceOrigin = {
      ref: reference,
      tool: 'to_base_units',
      input: parsed.data,
      inputRefs: referencesIn(parsed.data),
      output: {
        unit: 'base_units',
        asset: {
          ...asset,
          ...(parsed.data.asset.startsWith('<') && asset.address ? { address: parsed.data.asset } : {}),
        },
      },
    };
    current.recordOrigin(scope, origin);
    return { reference, inputUnit: 'token', outputUnit: 'base_units', asset };
  } catch {
    throw new ToolError(
      'RESULT_SAVE_FAILED',
      'The exact conversion result and provenance could not be saved.',
    );
  }
}
