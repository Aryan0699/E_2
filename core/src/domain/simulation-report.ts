import { z } from 'zod';

import {
  AddressSchema,
  ExecutionAccountSchema,
  IntentHashSchema,
  UintStringSchema,
  type ExecutionAccount,
} from './execution-intent.js';

const SIGNED_INT_PATTERN = /^(0|[1-9][0-9]*|-[1-9][0-9]*)$/;
const REASON_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_SYMBOL_PATTERN = /^[A-Za-z0-9.$_+\-]{1,11}$/;

export const SignedIntStringSchema = z
  .string()
  .regex(SIGNED_INT_PATTERN, 'Expected a normalized signed decimal string');

export const SimulationReasonCodeSchema = z
  .string()
  .regex(REASON_CODE_PATTERN, 'Expected a stable lower_snake_case reason code');

export const SimulatedChainSchema = z.object({
  chainId: z.number().int().positive().safe(),
  blockNumber: UintStringSchema,
  baseFeePerGas: UintStringSchema,
}).strict();

export const SimulatedAccountSchema = ExecutionAccountSchema;

export const SimulationOutcomeSchema = z.object({
  allSucceeded: z.boolean(),
  failedStep: z.number().int().positive().safe().nullable(),
}).strict();

const TransferFields = {
  from: AddressSchema,
  to: AddressSchema,
  value: UintStringSchema,
};

export const SimulatedTransferSchema = z.union([
  z.object({ token: AddressSchema, ...TransferFields }).strict(),
  z.object({ kind: z.literal('native'), ...TransferFields }).strict(),
]);

export const SimulatedStepSchema = z.object({
  index: z.number().int().positive().safe(),
  kind: z.enum(['native_transfer', 'erc20_transfer', 'contract_deploy', 'contract_setup', 'contract_call']),
  plainNativeRecipient: z.boolean().optional(),    // no code in the observed before and the after state 
  delegatedNativeRecipient: z.boolean().optional(), // native transfer to the delegate wallet 
  // as such no need of the two variable but its ok to have clear distiction 
  status: z.enum(['success', 'reverted', 'rejected', 'not_run']),
  reasonCode: SimulationReasonCodeSchema.nullable(),
  gasUsed: UintStringSchema,
  estimatedGasCost: UintStringSchema,
  maxGasCost: UintStringSchema,
  /** Asset transfer logs emitted on the fork. The event does not verify a balance change. */
  transfers: z.array(SimulatedTransferSchema).optional(),
}).strict().superRefine((step, ctx) => {
  if (step.status !== 'success' && step.transfers?.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['transfers'],
      message: 'only successful steps can have emitted transfers',
    });
  }
  if (step.status === 'success' && step.reasonCode !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['reasonCode'],
      message: 'a successful step must not have a reasonCode',
    });
  }
  if (step.status !== 'success' && step.status !== 'not_run' && step.reasonCode === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['reasonCode'],
      message: 'a failed step must have a reasonCode',
    });
  }
  if (step.status === 'not_run' && (
    step.gasUsed !== '0'
    || step.estimatedGasCost !== '0'
    || step.maxGasCost !== '0'
  )) {
    ctx.addIssue({
      code: 'custom',
      message: 'a not_run step cannot consume gas',
    });
  }
});

export const GasSummarySchema = z.object({
  estimated: UintStringSchema,
  maximum: UintStringSchema,
}).strict().superRefine((gas, ctx) => {
  if (BigInt(gas.maximum) < BigInt(gas.estimated)) {
    ctx.addIssue({
      code: 'custom',
      path: ['maximum'],
      message: 'maximum gas cost must not be lower than estimated gas cost',
    });
  }
});

const BalanceFields = {
  before: UintStringSchema,
  after: UintStringSchema,
  change: SignedIntStringSchema,
};

function checkBalanceMath(
  balance: { before: string; after: string; change: string },
  ctx: z.RefinementCtx,
): void {
  if (BigInt(balance.after) - BigInt(balance.before) !== BigInt(balance.change)) {
    ctx.addIssue({
      code: 'custom',
      path: ['change'],
      message: 'change must equal after minus before',
    });
  }
}

export const BalanceSchema = z.object(BalanceFields).strict().superRefine(checkBalanceMath);

export const TokenBalanceSchema = z.object({
  token: AddressSchema,
  symbol: z.string().regex(SAFE_SYMBOL_PATTERN).nullable(),
  decimals: z.number().int().min(0).max(255).nullable(),
  ...BalanceFields,
}).strict().superRefine(checkBalanceMath);

export const AccountStateSchema = z.object({
  native: BalanceSchema,
  entryPointDeposit: BalanceSchema.nullable().optional(),
  tokens: z.array(TokenBalanceSchema),
}).strict();

export const SimulationChecksSchema = z.object({
  stateRestored: z.boolean(),
  balanceChangesExplained: z.boolean(),
}).strict();

export const SimulationReportSchema = z.object({
  version: z.literal('1'),
  simulationId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128).optional(),
  requestId: z.string().min(1).max(100),
  intentHash: IntentHashSchema,
  chain: SimulatedChainSchema,
  account: SimulatedAccountSchema,
  outcome: SimulationOutcomeSchema,
  steps: z.array(SimulatedStepSchema).min(1),
  gas: GasSummarySchema,
  accountState: AccountStateSchema,
  notices: z.array(SimulationReasonCodeSchema).refine(
    (notices) => new Set(notices).size === notices.length,
    'notice codes must be unique',
  ),
  checks: SimulationChecksSchema,
  /** Deployed-contract checks: does what was created match what the user asked for. Absent for plain transfers. */
  intentChecks: z.array(z.object({ id: z.string().min(1).max(80), passed: z.boolean() }).strict()).max(100).optional(),
  durationMs: z.number().int().nonnegative(),
}).strict().superRefine((report, ctx) => {
  // Every step ran, but the contract it created does not match the request: fails on the last step.
  const intentFailed = report.intentChecks?.some((check) => !check.passed) === true;
  if (intentFailed && (report.outcome.allSucceeded || report.outcome.failedStep !== report.steps.length)) {
    if (!report.steps.some((step) => step.status === 'reverted' || step.status === 'rejected')) {
      ctx.addIssue({ code: 'custom', path: ['outcome'], message: 'a failed intent check fails the last step' });
    }
  }
  report.steps.forEach((step, index) => {
    if (step.index !== index + 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps', index, 'index'],
        message: 'step indexes must be consecutive and one-based',
      });
    }
  });

  const failed = report.steps.find(
    (step) => step.status === 'reverted' || step.status === 'rejected',
  );
  if (report.outcome.allSucceeded) {
    if (report.outcome.failedStep !== null || report.steps.some((step) => step.status !== 'success')) {
      ctx.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: 'a successful outcome requires every step to succeed and failedStep to be null',
      });
    }
  } else if (failed ? report.outcome.failedStep !== failed.index : !intentFailed) {
    ctx.addIssue({
      code: 'custom',
      path: ['outcome', 'failedStep'],
      message: 'failedStep must identify the first reverted or rejected step',
    });
  }

  const estimated = report.steps.reduce(
    (total, step) => total + BigInt(step.estimatedGasCost),
    0n,
  );
  const maximum = report.steps.reduce(
    (total, step) => total + BigInt(step.maxGasCost),
    0n,
  );
  if (estimated !== BigInt(report.gas.estimated)) {
    ctx.addIssue({
      code: 'custom',
      path: ['gas', 'estimated'],
      message: 'estimated gas total must equal the sum of step estimates',
    });
  }
  if (maximum !== BigInt(report.gas.maximum)) {
    ctx.addIssue({
      code: 'custom',
      path: ['gas', 'maximum'],
      message: 'maximum gas total must equal the sum of step maximums',
    });
  }
});

export type SimulatedChain = z.infer<typeof SimulatedChainSchema>;
export type SimulatedAccount = ExecutionAccount;
export type SimulationOutcome = z.infer<typeof SimulationOutcomeSchema>;
export type SimulatedStep = z.infer<typeof SimulatedStepSchema>;
export type SimulatedTransfer = z.infer<typeof SimulatedTransferSchema>;
export type GasSummary = z.infer<typeof GasSummarySchema>;
export type Balance = z.infer<typeof BalanceSchema>;
export type TokenBalance = z.infer<typeof TokenBalanceSchema>;
export type AccountState = z.infer<typeof AccountStateSchema>;
export type SimulationChecks = z.infer<typeof SimulationChecksSchema>;
export type SimulationReport = z.infer<typeof SimulationReportSchema>;

export function parseSimulationReport(value: unknown): SimulationReport {
  return SimulationReportSchema.parse(value);
}
