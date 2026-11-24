import fs from 'node:fs';
import { z } from 'zod';
import { ACCOUNT_TYPES, OPERATION_KINDS, type AcrossWalletLimits, type PhoneBook, type UserConfigurables } from './policy.types.js';

const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const Uint = z.string().regex(/^(0|[1-9][0-9]*)$/);
const ChainId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const AssetLimitSchema = z
  .object({
    chainId: ChainId,
    asset: z.union([z.literal('native'), Address]),
    amount: Uint,
  })
  .strict();

export const UserConfigurablesSchema = z
  .object({
    version: z.literal('1'),
    supportedOperations: z.array(z.enum(OPERATION_KINDS)).default([]),
    allowedChains: z.array(ChainId).default([]),
    customChains: z.array(z.object({ name: z.string().trim().min(1).max(80), chainId: ChainId }).strict()).optional(),
    maximumTransactionAmounts: z.array(AssetLimitSchema).default([]),
    maximumPromptAmounts: z.array(AssetLimitSchema).default([]),
    maximumGasCosts: z.array(z.object({ chainId: ChainId, amount: Uint }).strict()).default([]),
    dailySpendingLimits: z.array(AssetLimitSchema).default([]),
    monthlySpendingLimits: z.array(AssetLimitSchema).default([]),
    autopay: z.object({ enabled: z.boolean(), maximumTransactionAmount: Uint }).strict(),
  })
  .strict();

/** HTTP updates omit the internal version and paused autopay fields. */
export const PolicyUpdateSchema = UserConfigurablesSchema.omit({ version: true, autopay: true })
  .partial()
  .extend({
    // The stored policy supplies these defaults. An omitted PUT field must stay omitted.
    supportedOperations: UserConfigurablesSchema.shape.supportedOperations.unwrap().optional(),
    allowedChains: UserConfigurablesSchema.shape.allowedChains.unwrap().optional(),
    maximumTransactionAmounts: UserConfigurablesSchema.shape.maximumTransactionAmounts.unwrap().optional(),
    maximumPromptAmounts: UserConfigurablesSchema.shape.maximumPromptAmounts.unwrap().optional(),
    maximumGasCosts: UserConfigurablesSchema.shape.maximumGasCosts.unwrap().optional(),
    dailySpendingLimits: UserConfigurablesSchema.shape.dailySpendingLimits.unwrap().optional(),
    monthlySpendingLimits: UserConfigurablesSchema.shape.monthlySpendingLimits.unwrap().optional(),
  });

export const AcrossWalletLimitsSchema = z.object({
  version: z.literal('1'),
  dailyTransLimitAcrossWallets: z.array(AssetLimitSchema),
  monthlyTransLimitAcrossWallets: z.array(AssetLimitSchema),
}).strict();

export const AcrossWalletLimitsUpdateSchema = AcrossWalletLimitsSchema.omit({ version: true }).partial();

const PhoneBookSchema = z
  .object({
    version: z.literal('1'),
    blocked: z.array(z.object({ address: Address, reason: z.string().trim().min(1).max(300) }).strict()),
  })
  .strict();

export class PolicyConfigError extends Error {
  constructor(readonly file: string, readonly issues: readonly string[], options?: ErrorOptions) {
    super(`Invalid policy configuration in ${file}:\n  - ${issues.join('\n  - ')}`, options);
    this.name = 'PolicyConfigError';
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch (cause) {
    throw new PolicyConfigError(file, ['file must exist and contain valid JSON'], { cause });
  }
}

function issues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
}

function ensureUnique(file: string, values: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) throw new PolicyConfigError(file, [`duplicate ${label}: ${value}`]);
    seen.add(key);
  }
}

export function parseUserConfigurables(value: unknown, file = '<memory>'): UserConfigurables {
  const parsed = UserConfigurablesSchema.safeParse(value);
  if (!parsed.success) throw new PolicyConfigError(file, issues(parsed.error));
  ensureUnique(file, parsed.data.allowedChains.map(String), 'allowed chain');
  const customChains = parsed.data.customChains ?? [];
  ensureUnique(file, customChains.map((chain) => String(chain.chainId)), 'custom chain ID');
  ensureUnique(file, customChains.map((chain) => chain.name), 'custom chain name');
  for (const chain of customChains) {
    if (!parsed.data.allowedChains.includes(chain.chainId)) {
      throw new PolicyConfigError(file, [`custom chain ${chain.name} must be in allowedChains`]);
    }
  }
  ensureUnique(
    file,
    parsed.data.maximumTransactionAmounts.map((limit) => `${limit.chainId}:${limit.asset}`),
    'transaction limit',
  );
  ensureUnique(file, parsed.data.maximumGasCosts.map((limit) => String(limit.chainId)), 'gas limit');
  ensureUnique(file, parsed.data.maximumPromptAmounts.map((limit) => `${limit.chainId}:${limit.asset}`), 'prompt limit');
  ensureUnique(file, parsed.data.dailySpendingLimits.map((limit) => `${limit.chainId}:${limit.asset}`), 'daily limit');
  ensureUnique(file, parsed.data.monthlySpendingLimits.map((limit) => `${limit.chainId}:${limit.asset}`), 'monthly limit');
  return parsed.data;
}

export function parseAcrossWalletLimits(value: unknown, file = '<memory>'): AcrossWalletLimits {
  const parsed = AcrossWalletLimitsSchema.safeParse(value);
  if (!parsed.success) throw new PolicyConfigError(file, issues(parsed.error));
  ensureUnique(file, parsed.data.dailyTransLimitAcrossWallets.map((limit) => `${limit.chainId}:${limit.asset}`), 'across-wallet daily limit');
  ensureUnique(file, parsed.data.monthlyTransLimitAcrossWallets.map((limit) => `${limit.chainId}:${limit.asset}`), 'across-wallet monthly limit');
  return parsed.data;
}

export function parsePhoneBook(value: unknown, file = '<memory>'): PhoneBook {
  const parsed = PhoneBookSchema.safeParse(value);
  if (!parsed.success) throw new PolicyConfigError(file, issues(parsed.error));
  ensureUnique(file, parsed.data.blocked.map((entry) => entry.address), 'blocked address');
  return parsed.data;
}

export function loadPolicyConfiguration(paths: {
  readonly userConfigurables: string;
  readonly phoneBook: string;
}): { readonly user: UserConfigurables; readonly phoneBook: PhoneBook } {
  return {
    user: parseUserConfigurables(readJson(paths.userConfigurables), paths.userConfigurables),
    phoneBook: parsePhoneBook(readJson(paths.phoneBook), paths.phoneBook),
  };
}

export { ACCOUNT_TYPES };
