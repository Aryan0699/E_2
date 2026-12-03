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
    /** Gas the executor paid for this step (the payment itself comes out of the vault). */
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
    /** Gas the executor paid for the whole ticket. */
    readonly chargedWei: string;
    readonly gasUsed: string;
  };
  readonly failure: { readonly stepIndex: number | null; readonly reasonCode: string; readonly reason: string } | null;
  /** Unused since v2 (the vault's on-chain policy is the budget; see GET /autopay). Kept for older reports. */
  readonly budget: { readonly budgetWei: string; readonly spentWei: string; readonly remainingWei: string } | null;
}

const REASONS: Record<string, string> = {
  tx_reverted: 'The transaction was mined but reverted on chain: the vault refused it, so nothing but gas was spent.',
  tx_not_for_ticket: 'The chain did not show a transaction matching what was checked.',
  // Routing / local soft policy
  autopay_not_set_up: 'Autopay is not set up for this network.',
  autopay_paused: 'Autopay is paused.',
  autopay_not_a_transfer: 'Autopay only pays plain ETH or token transfers; swaps, approvals and other contract calls always need your wallet.',
  autopay_executor_no_gas: 'The executor has no ETH left for network fees. Top it up on the Autopay page.',
  autopay_executor_changed: 'The vault no longer lists this device as its executor.',
  autopay_chain_unavailable: 'The network could not be reached to check your vault.',
  autopay_soft_expired: 'Your local Autopay rules have expired.',
  autopay_soft_recipient_not_allowed: 'This recipient is not enabled in your Autopay rules.',
  autopay_soft_token_not_allowed: 'This token is not enabled in your Autopay rules.',
  autopay_soft_over_max_per_tx: 'This is more than your Autopay per-payment limit.',
  autopay_soft_over_period_limit: 'This would go over your Autopay limit for the current period.',
  autopay_soft_cooldown: 'This recipient was paid too recently (Autopay cooldown).',
  // The vault contract (hard policy, enforced on chain)
  vault_not_executor: 'The vault refused: this device is not its executor (it was changed or revoked).',
  vault_inactive: 'The vault refused: Autopay is switched off in the vault.',
  vault_expired: 'The vault refused: its Autopay permission has expired.',
  vault_recipient_not_allowed: 'The vault refused: this recipient is not on its allowlist.',
  vault_token_not_enabled: 'The vault refused: this token is not enabled in it.',
  vault_zero_amount: 'The vault refused a zero amount.',
  vault_exceeds_max_per_tx: 'The vault refused: this is more than its per-payment limit.',
  vault_period_limit_exceeded: 'The vault refused: this would go over its limit for the current period.',
  vault_over_period_limit: 'The vault refused: together these payments go over its limit for the current period.',
  vault_over_max_per_tx: 'The vault refused: this is more than its per-payment limit.',
  vault_cooldown_active: 'The vault refused: this recipient was paid too recently (cooldown).',
  vault_cooldown: 'The vault refused: one request pays the same recipient twice within the cooldown.',
  vault_token_not_allowed: 'The vault refused: this token is not enabled in it.',
  vault_insufficient_balance: 'The vault does not hold enough of this token. Deposit more from your wallet.',
  vault_native_transfer_failed: 'The recipient refused the ETH transfer.',
  vault_check_unavailable: 'The vault could not be asked whether this payment is allowed.',
  // Sending
  autopay_not_a_vault_call: 'Refused to sign: the transaction was not a payment from your vault.',
  autopay_vault_inactive: 'Autopay was switched off before this could be sent.',
  autopay_insufficient_funds: 'The executor has no ETH left for gas. Top it up from the Autopay page.',
  autopay_nonce_conflict: 'The network rejected the transaction nonce (another executor transaction got there first).',
  autopay_rpc_error: 'The network node could not be reached to send the transaction.',
  autopay_step_timeout: 'The transaction was sent but not confirmed in time; check its hash on a block explorer.',
  autopay_step_failed: 'The transaction was sent but the on-chain check failed.',
  autopay_owner_mismatch: 'This transaction belongs to another account, so autopay refused it.',
  autopay_chain_mismatch: 'This transaction is for another chain than your vault.',
  autopay_account_mismatch: 'This transaction is not from your vault.',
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
      const simulated = sim?.steps.find((s) => s.step === request.stepIndex) ?? sim?.steps[offset];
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
