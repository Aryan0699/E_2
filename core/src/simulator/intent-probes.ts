import type { PublicClient } from 'viem';

import type { ExecutionIntent } from '../domain/execution-intent.js';

/**
 * Plug-in point for "does what this intent deployed match what the user asked for". The simulator knows nothing
 * about contracts: the contracts module registers a probe at startup. Probes must be read-only (eth_call), so they
 * never change the fork the remaining checks run on.
 */
export interface IntentCheck {
  readonly id: string;
  readonly passed: boolean;
}

export type IntentProbe = (intent: ExecutionIntent, client: PublicClient) => Promise<readonly IntentCheck[] | undefined>;

let registered: IntentProbe | undefined;

export function setIntentProbe(probe: IntentProbe | undefined): void {
  registered = probe;
}

/** Runs the probe for intents that deploy something; undefined otherwise (plain transfers are unaffected). */
export async function runIntentProbe(intent: ExecutionIntent, client: PublicClient): Promise<readonly IntentCheck[] | undefined> {
  if (!registered || !intent.steps.some((step) => step.kind === 'contract_deploy')) return undefined;
  try {
    return await registered(intent, client);
  } catch {
    // A probe that cannot run is a failed check, never a silent pass.
    return [{ id: 'probe_failed', passed: false }];
  }
}
