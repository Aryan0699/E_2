// autopay.report.ts
// The owner's account of one autopay ticket: what was attempted, what the simulation predicted, what the chain did,
// and, when it failed, why in plain words. HOST ONLY: holds addresses and amounts. Never give it to the model.

import type { ExecutionTicket } from '../domain/execution-ticket.js';
import type { TokenChange } from '../orchestrator/simulation-summary.js';

export interface AutopayStepReport {
  readonly stepIndex: number;
  readonly kind: string | null;
  /** What was (or would have been) sent. */
  readonly attempted: {
    readonly from: string;
    readonly to: string;
    readonly valueWei: string;
    /** First 4 bytes of calldata (the function called), or null for a plain transfer. */
    readonly selector: string | null;
    readonly dataBytes: number;
  };
  /** What the simulation predicted for this step on its own. */
  readonly simulated: {
    readonly status: string;
    readonly gasUsed: string;
    readonly gasCostWei: string;
    readonly nativeChangeWei: string;
    readonly tokenChanges: readonly TokenChange[];
  } | null;
  /** What happened on chain; null when it was never sent. */
  readonly actual: {
    readonly status: 'confirmed' | 'reverted' | 'mismatch' | 'pending';
    readonly txHash: string;
    readonly blockNumber: string | null;
    readonly gasUsed: string | null;
    readonly effectiveGasPriceWei: string | null;
    readonly gasCostWei: string | null;
    /** value + gas actually paid: what was charged to the budget. */
    readonly chargedWei: string | null;
  } | null;
  readonly outcome: 'succeeded' | 'failed' | 'not_sent';
  readonly reasonCode: string | null;
  readonly reason: string | null;
}

export interface AutopayReport {
  readonly ticketId: string;
  readonly chainId: number;
  readonly from: string;
  readonly status: 'running' | 'succeeded' | 'failed' | 'declined';
  /** One sentence for the top of the card. */
  readonly headline: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly steps: readonly AutopayStepReport[];
  readonly totals: {
    /** Predicted by the simulation for the whole ticket. */
    readonly simulatedNativeChangeWei: string | null;
    readonly simulatedGasCostWei: string | null;
    readonly simulatedTokenChanges: readonly TokenChange[];
    /** Charged to the autopay budget (value + gas actually paid). */
    readonly chargedWei: string;
    readonly gasUsed: string;
  };
  readonly failure: { readonly stepIndex: number | null; readonly reasonCode: string; readonly reason: string } | null;
  /** Budget after this ticket. */
  readonly budget: { readonly budgetWei: string; readonly spentWei: string; readonly remainingWei: string } | null;
}

const REASONS: Record<string, string> = {
  tx_reverted: 'The transaction was mined but reverted on chain: the contract refused it, so nothing but gas was spent.',
  tx_not_for_ticket: 'The chain did not show a transaction matching what was checked.',
  autopay_over_tx_limit: 'A step sends more than your autopay per-transaction limit, so autopay did not send it.',
  autopay_budget_exceeded: 'This would go over what is left of your autopay budget, so autopay did not send it.',
  autopay_token_invalid: 'The autopay session id did not unlock the wallet (wrong, replaced or expired), so nothing was signed.',
  autopay_not_armed: 'No autopay session id came with your message, so autopay could not unlock the wallet.',
  autopay_session_inactive: 'Autopay was turned off or expired before this step could be signed.',
  autopay_authorization_invalid: 'The one-time authorization for this transaction did not check out, so it was not signed.',
  autopay_request_mismatch: 'The transaction did not match the autopay wallet or chain it was checked for.',
  autopay_insufficient_funds: 'The autopay wallet does not hold enough ETH for this amount plus gas. Fund it and try again.',
  autopay_nonce_conflict: 'The network rejected the transaction nonce (another transaction from this wallet got there first).',
  autopay_rpc_error: 'The network node could not be reached to send the transaction.',
  autopay_step_timeout: 'The transaction was sent but not confirmed in time; check its hash on a block explorer.',
  autopay_step_failed: 'The transaction was sent but the on-chain check failed.',
  autopay_owner_mismatch: 'This transaction belongs to another account, so autopay refused it.',
  autopay_chain_mismatch: 'This transaction is for another chain than your autopay wallet.',
  autopay_account_type: 'Autopay only sends from its own plain wallet (EOA).',
  autopay_account_mismatch: 'This transaction is not from your autopay wallet.',
  autopay_not_simulated: 'This transaction was never simulated, so autopay will not send it.',
  autopay_interrupted: 'The server restarted while this was running; nothing more was sent.',
  autopay_state_changed: 'The transaction state changed while autopay was sending it; it stopped to be safe.',
  autopay_ticket_expired: 'The checked transaction expired before it could be sent; ask again.',
  autopay_invalid_state: 'The checked transaction was no longer waiting to be sent.',
};

export function reasonText(code: string): string {
  if (REASONS[code]) return REASONS[code];
  if (code.startsWith('tx_mismatch_')) {
    return `What was mined differs from what was checked (${code.slice('tx_mismatch_'.length).replace(/_/g, ' ')}).`;
  }
  return `It failed (${code}).`;
}

/** The report before anything is sent: attempted + simulated per step. */
export function initialReport(ticket: ExecutionTicket, now: number): AutopayReport {
  const sim = ticket.simulation;
  return {
    ticketId: ticket.id,
    chainId: ticket.chainId,
    from: ticket.account.address.toLowerCase(),
    status: 'running',
    headline: 'Sending with autopay…',
    startedAt: now,
    finishedAt: null,
    steps: ticket.transactionRequests.map((request, offset) => {
      const planned = ticket.plan ? ticket.plan.keptSteps[offset] : request.stepIndex;
      const simulated = sim?.steps.find((s) => s.step === planned) ?? sim?.steps[offset];
      const data = request.data.length > 2 ? request.data : null;
      return {
        stepIndex: request.stepIndex,
        kind: simulated?.kind ?? null,
        attempted: {
          from: request.from.toLowerCase(),
          to: request.to.toLowerCase(),
          valueWei: request.value,
          selector: data ? data.slice(0, 10) : null,
          dataBytes: (request.data.length - 2) / 2,
        },
        simulated: simulated
          ? {
            status: simulated.status,
            gasUsed: simulated.gasUsed,
            gasCostWei: simulated.gasCost,
            nativeChangeWei: simulated.nativeChange,
            tokenChanges: simulated.tokenChanges,
          }
          : null,
        actual: null,
        outcome: 'not_sent',
        reasonCode: null,
        reason: null,
      };
    }),
    totals: {
      simulatedNativeChangeWei: sim?.total.nativeChange ?? null,
      simulatedGasCostWei: sim?.total.gasCost ?? null,
      simulatedTokenChanges: sim?.total.tokenChanges ?? [],
      chargedWei: '0',
      gasUsed: '0',
    },
    failure: null,
    budget: null,
  };
}

export function withStep(report: AutopayReport, stepIndex: number, change: Partial<AutopayStepReport>): AutopayReport {
  return { ...report, steps: report.steps.map((step) => (step.stepIndex === stepIndex ? { ...step, ...change } : step)) };
}

export function finish(
  report: AutopayReport,
  outcome: { status: 'succeeded' | 'failed' | 'declined'; failure?: { stepIndex: number | null; reasonCode: string } },
  budget: AutopayReport['budget'],
  now: number,
): AutopayReport {
  const charged = report.steps.reduce((sum, s) => sum + BigInt(s.actual?.chargedWei ?? '0'), 0n);
  const gas = report.steps.reduce((sum, s) => sum + BigInt(s.actual?.gasUsed ?? '0'), 0n);
  const failure = outcome.failure
    ? { stepIndex: outcome.failure.stepIndex, reasonCode: outcome.failure.reasonCode, reason: reasonText(outcome.failure.reasonCode) }
    : null;
  const steps = failure?.stepIndex != null
    ? report.steps.map((s) => (s.stepIndex === failure.stepIndex ? { ...s, outcome: 'failed' as const, reasonCode: failure.reasonCode, reason: failure.reason } : s))
    : report.steps;
  const sent = steps.filter((s) => s.actual).length;
  const headline = outcome.status === 'succeeded'
    ? `Done: ${steps.length} transaction${steps.length === 1 ? '' : 's'} confirmed, ${gas} gas used.`
    : outcome.status === 'declined'
      ? `Not sent: ${failure?.reason ?? 'autopay declined it.'}`
      : `Failed${failure?.stepIndex != null ? ` at step ${failure.stepIndex}` : ''}: ${failure?.reason ?? 'unknown reason.'}${sent > 0 ? ` ${sent} step${sent === 1 ? ' was' : 's were'} sent before that.` : ' Nothing was sent.'}`;
  return {
    ...report,
    status: outcome.status,
    headline,
    finishedAt: now,
    steps,
    totals: { ...report.totals, chargedWei: charged.toString(), gasUsed: gas.toString() },
    failure,
    budget,
  };
}
