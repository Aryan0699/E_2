import type { TicketStatus, SwapContinuation } from './types.js';

/** Plain-language text for codes the backend sends. Unknown codes are shown as they are, never hidden. */

const NOTICES: Readonly<Record<string, string>> = {
  contract_effects_not_fully_checked: 'Arbitrary contract call: approvals, NFT changes, internal recipients and all token effects are not fully checked. Review the contract and calldata in your wallet; simulation success is not a safety guarantee.',
  state_not_restored: 'The simulation could not be fully verified.',
  token_balance_unavailable: 'A token balance could not be read during the simulation.',
  balance_changes_unexplained: 'Your balances moved differently from what the steps say.',
  eth_change_unexplained: 'Your ETH changed by more or less than the amount sent plus gas.',
  token_not_contract: 'A token address has no contract: the transfer would move nothing.',
  unexpected_token: 'A token that no step mentions changed your balance.',
  unexpected_token_change: 'A token balance changed differently from what the steps send.',
  events_disagree_with_balance: 'The token reports a different change than your real balance shows.',
  recipient_receives_less: 'The recipient receives less than you send (e.g. a transfer fee).',
  recipient_is_self: 'A step sends to your own account: it costs gas and changes nothing.',
  recipient_is_contract: 'A recipient is a contract: its code runs when it receives.',
  recipient_is_delegated: 'A recipient is a delegated wallet: code runs when it receives.',
  duplicate_symbol: 'Different tokens in this request use the same symbol (one may be a copy).',
  symbol_hidden: "A token's name looked unusual and was hidden.",
};

const REASONS: Readonly<Record<string, string>> = {
  // Why the simulation failed a step
  not_enough_eth: 'Not enough ETH for this step (amount plus gas).',
  not_enough_tokens: 'Not enough tokens for this step.',
  nonce_mismatch: 'The account nonce did not match.',
  nonce_out_of_range: 'The nonce was out of range.',
  fee_too_low: 'The fee was too low.',
  gas_too_low: 'The gas limit was too low.',
  transfer_to_zero_address: 'It sends to the zero address.',
  token_refused: 'The token contract refused the transfer.',
  contract_reverted: 'The contract call reverted.',
  recipient_refused: 'The recipient refused the payment.',
  node_refused: 'The network node refused the transaction.',
  receipt_timeout: 'The simulation timed out waiting for this step.',
  out_of_gas_or_unknown: 'It would fail (out of gas or another reason).',
  step_failed: 'It would fail on chain.',
  tx_reverted: 'A transaction was mined but reverted.',
  tx_mismatch_chain_id: 'The wallet sent on a different chain than approved.',
  tx_mismatch_to: 'The wallet sent to a different address than approved.',
  tx_mismatch_value: 'The wallet sent a different amount than approved.',
  tx_mismatch_data: 'The wallet sent different data than approved.',
  tx_mismatch_nonce: 'The wallet used a different nonce than approved.',
  tx_mismatch_gas: 'The wallet used a different gas limit than approved.',
  tx_mismatch_max_fee_per_gas: 'The wallet used a different fee than approved.',
  tx_mismatch_max_priority_fee_per_gas: 'The wallet used a different priority fee than approved.',
  user_rejected: 'You declined this request.',
  wallet_rejected: 'You declined in your wallet.',
  ticket_expired: 'This request was not approved in time. Ask the assistant to propose it again.',
  // API refusals
  ticket_not_found: 'This request does not exist, or it is not yours.',
  invalid_state: 'This request cannot do that in its current state.',
  intent_hash_mismatch: 'The approval does not match the checked request.',
  step_out_of_order: 'Steps must be sent in order.',
  step_already_submitted: 'A different transaction was already reported for this step.',
  step_pending: 'A sent transaction is still waiting for the chain.',
  tx_hash_reused: 'That transaction was already used for another step.',
  tx_not_for_ticket: 'The reported transaction does not belong to this request.',
  conflict: 'The request changed at the same time. Please try again.',
  unauthenticated: 'Please sign in.',
};

const STATUSES: Readonly<Record<TicketStatus, string>> = {
  awaiting_approval: 'Waiting for your approval',
  approved: 'Approved, ready to send',
  executing: 'Sending',
  succeeded: 'Done',
  failed: 'Failed',
  rejected: 'Declined',
  expired: 'Expired',
};

export const noticeText = (code: string): string => NOTICES[code] ?? code;
export const reasonText = (code: string): string => REASONS[code] ?? code;
export const statusText = (status: TicketStatus): string => STATUSES[status] ?? status;

/** Progress of the swap linked to an already-confirmed approval. */
export function swapProgress(continuation: SwapContinuation): {
  kind: 'preparing' | 'ready' | 'submitted' | 'succeeded' | 'failed';
  message: string;
} {
  if (continuation.state === 'failed') {
    return { kind: 'failed', message: 'Approval confirmed. Swap preparation failed. ' + (continuation.message ?? 'Open the approval ticket for details.') };
  }
  if (continuation.state !== 'ready') {
    return { kind: 'preparing', message: 'Approval confirmed. Preparing your swap with a fresh quote…' };
  }
  if (continuation.swapStatus === 'succeeded') return { kind: 'succeeded', message: 'Your swap is confirmed.' };
  if (['failed', 'rejected', 'expired'].includes(continuation.swapStatus ?? '')) {
    const message = continuation.swapStatus === 'failed' ? 'The swap transaction failed.' :
      continuation.swapStatus === 'expired' ? 'The swap proposal expired before approval.' : 'The swap proposal was declined.';
    return { kind: 'failed', message: message + (continuation.swapReason ? ' ' + reasonText(continuation.swapReason) : '') };
  }
  if (continuation.swapStatus === 'executing') return { kind: 'submitted', message: 'Swap submitted. Waiting for on-chain confirmation.' };
  return { kind: 'ready', message: 'Your swap is ready. Review the amount, minimum output and gas, then sign in your wallet.' };
}
