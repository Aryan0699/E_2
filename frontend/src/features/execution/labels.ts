import type { TicketStatus } from './types.js';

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
  contract_created: 'A new contract is created by this request.',
  created_token: 'You receive tokens from the contract this request creates.',
  intent_check_failed: 'The contract that would be created does NOT match what you asked for. Do not approve.',
};

const REASONS: Readonly<Record<string, string>> = {
  recipient_blocked: 'The recipient is blocked by your policy.',
  transaction_limit_exceeded: 'This step exceeds your per-transaction amount limit.',
  unsupported_operation: 'This operation is not enabled in your policy.',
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
  contract_call_failed: 'Creating or setting up the contract failed.',
  intent_check_failed: 'The created contract does not match your request.',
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
  test_claim_discarded: 'Old test request discarded.',
  user_rejected: 'You declined this request.',
  wallet_request_pending: 'A previous wallet request is unresolved; it may not have an open MetaMask popup.',
  partial_execution: 'Some transactions were skipped or failed. See each item for details.',
  blocked_after_mismatch: 'Not sent because verification found a different transaction.',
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
  awaiting_approval: 'Ready for wallet',
  partially_succeeded: 'Partially completed',
  approved: 'Ready to send',
  executing: 'Sending',
  succeeded: 'Done',
  failed: 'Failed',
  rejected: 'Declined',
  expired: 'Expired',
};

export const noticeText = (code: string): string => NOTICES[code] ?? code;
export const reasonText = (code: string): string => REASONS[code] ?? code;
export const statusText = (status: TicketStatus): string => STATUSES[status] ?? status;
