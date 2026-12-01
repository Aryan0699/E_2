import type { SimulationReport } from '../simulator/index.js';
import type { SimulatedTransfer } from '../domain/simulation-report.js';

/**
 * Per-step view of one request's simulation, compiled from the cumulative step reports.
 *
 * The simulator runs every step once, on one fork, each on top of the previous ones, and its report for step N
 * covers steps 1..N. This summary splits that back into what each step did on its own:
 *   step N's balance change = (balance after step N) − (balance after step N−1)
 * and adds the totals for the whole simulation.
 *
 * HOST ONLY: it holds amounts and token addresses. Store it with the run; never log it or show it to the model.
 */
export interface SimulationSummary {
  readonly originalOutcomes?: readonly {
    readonly step: number;
    readonly status: string;
    readonly reasonCode: string | null;
    readonly executableStep: number | null;
  }[];
  readonly simulation: {
    readonly chainId: number;
    /** The block the fork started from. */
    readonly blockNumber: string;
    /** Local process id of the fork the steps ran on (null when the simulator did not say). */
    readonly forkPid: number | null;
    /** Steps that ran (a failed step stops the run, so this can be fewer than the intent has). */
    readonly steps: number;
    readonly allSucceeded: boolean;
    readonly failedStep: number | null;
    readonly balanceChangesExplained: boolean;
    readonly notices: readonly string[];
    /** Deployed-contract checks from the last report (absent for plain transfers). */
    readonly intentChecks?: readonly { readonly id: string; readonly passed: boolean }[];
  };
  readonly steps: readonly SimulationStepSummary[];
  readonly total: {
    readonly nativeChange: string;
    readonly gasCost: string;
    readonly maxGasCost: string;
    readonly tokenChanges: readonly TokenChange[];
  };
}

export interface SimulationStepSummary {
  readonly step: number;
  readonly kind: string;
  readonly status: string;
  readonly reasonCode: string | null;
  readonly gasUsed: string;
  readonly gasCost: string;
  readonly maxGasCost: string;
  /** This step alone: ETH change of the account in wei, gas included. */
  readonly nativeChange: string;
  /** This step alone: token balance changes of the account (only tokens that changed). */
  readonly tokenChanges: readonly TokenChange[];
  readonly transfers?: readonly SimulatedTransfer[];
}

export interface TokenChange {
  readonly token: string;
  readonly symbol: string | null;
  readonly decimals: number | null;
  readonly change: string;
}

/**
 * Builds the summary from reports[N-1] = report for steps 1..N, in step order. Returns null when there are no
 * reports (the run stopped before any simulation).
 */
export function buildSimulationSummary(
  reports: readonly SimulationReport[],
  fork?: { readonly pid: number | undefined },
): SimulationSummary | null {
  const last = reports.at(-1);
  if (!last) return null;

  const steps = last.steps.map((own, offset): SimulationStepSummary => {
    if (own.index !== offset + 1) throw new Error('reports are not in step order');
    const report = reports[offset];
    if (!report || own.status === 'not_run') {
      return {
        step: own.index,
        kind: own.kind,
        status: own.status,
        reasonCode: own.reasonCode,
        gasUsed: own.gasUsed,
        gasCost: own.estimatedGasCost,
        maxGasCost: own.maxGasCost,
        nativeChange: '0',
        tokenChanges: [],
      };
    }
    const previous = offset === 0 ? undefined : reports[offset - 1];
    return {
      step: own.index,
      kind: own.kind,
      status: own.status,
      reasonCode: own.reasonCode,
      gasUsed: own.gasUsed,
      gasCost: own.estimatedGasCost,
      maxGasCost: own.maxGasCost,
      nativeChange: (
        BigInt(report.accountState.native.after)
        - BigInt(previous?.accountState.native.after ?? report.accountState.native.before)
      ).toString(),
      tokenChanges: tokenDelta(report, previous),
      // The final cumulative report omits events from steps rolled back since their own report.
      ...(own.status === 'success' && own.transfers?.length ? { transfers: own.transfers } : {}),
    };
  });

  return {
    simulation: {
      chainId: last.chain.chainId,
      blockNumber: last.chain.blockNumber,
      forkPid: fork?.pid ?? null,
      steps: steps.length,
      allSucceeded: last.outcome.allSucceeded,
      failedStep: last.outcome.failedStep,
      balanceChangesExplained: last.checks.balanceChangesExplained,
      notices: [...last.notices],
      ...(last.intentChecks ? { intentChecks: last.intentChecks.map((c) => ({ id: c.id, passed: c.passed })) } : {}),
    },
    steps,
    total: {
      nativeChange: last.accountState.native.change,
      gasCost: last.gas.estimated,
      maxGasCost: last.gas.maximum,
      tokenChanges: last.accountState.tokens
        .filter((token) => token.change !== '0')
        .map((token) => ({ token: token.token, symbol: token.symbol, decimals: token.decimals, change: token.change })),
    },
  };
}

/** Token changes caused by this step alone. A token first seen in this report starts from its `before` balance. */
function tokenDelta(report: SimulationReport, previous: SimulationReport | undefined): TokenChange[] {
  const before = new Map(
    (previous?.accountState.tokens ?? []).map((token) => [token.token.toLowerCase(), BigInt(token.after)]),
  );
  const changes: TokenChange[] = [];
  for (const token of report.accountState.tokens) {
    const start = before.get(token.token.toLowerCase()) ?? BigInt(token.before);
    const change = BigInt(token.after) - start;
    if (change !== 0n) {
      changes.push({ token: token.token, symbol: token.symbol, decimals: token.decimals, change: change.toString() });
    }
  }
  return changes;
}
