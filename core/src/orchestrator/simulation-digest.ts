import type { SimulationReport } from '../simulator/index.js';
import { safeCount, safeReasonCode } from './orchestrator.result.js';

const MAX_STEPS = 10;
const STEP_KINDS = ['native_transfer', 'erc20_transfer', 'contract_deploy', 'contract_setup', 'contract_call'] as const;
const STEP_STATUSES = ['success', 'reverted', 'rejected', 'not_run'] as const;

/**
 * The model's view of a simulation: what happened, in stable codes, so the agent can reason about it ("step 2 would
 * revert", "the recipient is a contract"). It is the counterpart of the user's approval view, which shows the real
 * values from the same reports.
 *
 * LLM-SAFE: enums, codes, step indexes and booleans only. Never addresses, amounts, balances, gas, calldata or hashes.
 * Every value is checked on the way in; anything unexpected becomes `unknown` / `invalid_reason_code`.
 */
export interface SimulationDigest {
  readonly allSucceeded: boolean;
  readonly failedStep: number | null;
  /** False when the account's balance changes could not be fully explained by the steps (worth flagging). */
  readonly balanceChangesExplained: boolean;
  readonly notices: readonly string[];
  readonly steps: readonly SimulationDigestStep[];
}

export interface SimulationDigestStep {
  readonly stepIndex: number;
  readonly kind: (typeof STEP_KINDS)[number] | 'unknown';
  readonly status: (typeof STEP_STATUSES)[number] | 'unknown';
  readonly reasonCode: string | null;
}

/**
 * Builds the digest from the last report of a run (it covers steps 1..N). Returns null when nothing was simulated.
 */
export function buildSimulationDigest(reports: readonly SimulationReport[]): SimulationDigest | null {
  const last = reports.at(-1);
  if (!last) return null;
  const steps = Array.isArray(last.steps) ? last.steps : [];
  return {
    allSucceeded: last.outcome?.allSucceeded === true,
    failedStep: safeCount(last.outcome?.failedStep, MAX_STEPS),
    balanceChangesExplained: last.checks?.balanceChangesExplained === true,
    notices: Array.isArray(last.notices) ? last.notices.map(safeReasonCode) : [],
    steps: steps.slice(0, MAX_STEPS).map((step, offset) => ({
      stepIndex: safeCount(step?.index, MAX_STEPS) ?? offset + 1,
      kind: oneOf(STEP_KINDS, step?.kind),
      status: oneOf(STEP_STATUSES, step?.status),
      reasonCode: step?.reasonCode === null || step?.reasonCode === undefined ? null : safeReasonCode(step.reasonCode),
    })),
  };
}

function oneOf<const T extends readonly string[]>(allowed: T, value: unknown): T[number] | 'unknown' {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value : 'unknown';
}
