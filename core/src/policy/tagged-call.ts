import { decodeAnnotatedCall } from '../domain/call-annotations.js';
import type { ContractCallStep } from '../domain/execution-intent.js';

export interface SkippedParameterCheck {
  readonly status: 'not_evaluated';
  readonly check: 'recipient_block' | 'spending_limits' | 'parameter_semantics' | 'approval_limit';
  readonly reason: 'missing_annotations' | 'no_recipient_tag' | 'no_amount_tag' | 'unsupported_tag' | 'approval_policy_unavailable' | 'ambiguous_amounts' | 'asset_unknown';
  readonly parameterIndex?: number;
}
export interface TaggedCallAnalysis {
  readonly recipients: string[];
  readonly spending: { asset: { kind: 'erc20'; token: string }; amount: string }[];
  readonly approvals?: { asset: { kind: 'erc20'; token: string }; amount: string }[];
  readonly skipped: SkippedParameterCheck[];
}

/** Best effort: trust role assertions, but read values only from canonical, validated calldata. */
export function analyzeTaggedCall(step: ContractCallStep): TaggedCallAnalysis {
  const result: TaggedCallAnalysis = { recipients: [], spending: [], skipped: [] };
  const skip = (check: SkippedParameterCheck['check'], reason: SkippedParameterCheck['reason'], parameterIndex?: number) => {
    result.skipped.push({ status: 'not_evaluated', check, reason, ...(parameterIndex === undefined ? {} : { parameterIndex }) });
  };
  if (!step.call) {
    skip('recipient_block', 'missing_annotations');
    skip('spending_limits', 'missing_annotations');
    return result;
  }
  const args = decodeAnnotatedCall(step.call, step.data);
  if (step.call.function_name === 'exactInputSingle'
    && step.call.input_types.join(',') === '(address,address,uint24,address,uint256,uint256,uint160)'
    && step.call.parameter_tags.join(',') === 'swap_exact_input_single') {
    const tuple = args[0] as readonly unknown[];
    const token = String(tuple[0]).toLowerCase();
    const amount = String(tuple[4]);
    const recipient = String(tuple[3]).toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(token) || !/^[1-9][0-9]*$/.test(amount)) throw new Error('Invalid swap input');
    result.recipients.push(recipient);
    if (BigInt(step.value) > 0n) {
      if (step.value !== amount) throw new Error('Native swap value must equal amountIn');
    } else result.spending.push({ asset: { kind: 'erc20', token }, amount });
    return result;
  }
  if (step.call.function_name === 'approve' && step.call.input_types.join(',') === 'address,uint256'
    && step.call.parameter_tags.join(',') === 'spender_address,approval_amount') {
    const amount = String(args[1]);
    if (amount === '0') return result;
    result.recipients.push(String(args[0]).toLowerCase());
    // An allowance is bounded per transaction, but is not another outgoing token transfer.
    return { ...result, approvals: [{ asset: { kind: 'erc20', token: step.to.toLowerCase() }, amount }] };
  }
  const assets: string[] = [];
  const amounts: string[] = [];
  step.call.parameter_tags.forEach((tag, i) => {
    switch (tag) {
      case 'recipient_address': result.recipients.push(String(args[i]).toLowerCase()); break;
      case 'asset_address': assets.push(String(args[i]).toLowerCase()); break;
      case 'amount_transferred':
      case 'maximum_amount_transferred': amounts.push(String(args[i])); break;
      case 'spender_address':
      case 'approval_amount': skip('approval_limit', 'approval_policy_unavailable', i); break;
      default: skip('parameter_semantics', 'unsupported_tag', i);
    }
  });
  if (result.recipients.length === 0) skip('recipient_block', 'no_recipient_tag');
  if (amounts.length === 0) skip('spending_limits', 'no_amount_tag');
  else if (amounts.length > 1) skip('spending_limits', 'ambiguous_amounts');
  else {
    // Direct transfer has no token-address argument: its target is the token.
    // For other functions a single asset_address is required. Never infer token units from a symbol or number.
    const directTransfer = step.call.function_name === 'transfer'
      && step.call.input_types.length === 2
      && /^0xa9059cbb[0-9a-fA-F]{128}$/.test(step.data)
      && step.call.parameter_tags[1] !== undefined
      && ['amount_transferred', 'maximum_amount_transferred'].includes(step.call.parameter_tags[1]);
    const token = assets.length === 1 ? assets[0] : assets.length === 0 && directTransfer ? step.to.toLowerCase() : undefined;
    if (!token) skip('spending_limits', 'asset_unknown');
    else result.spending.push({ asset: { kind: 'erc20', token }, amount: amounts[0]! });
  }
  return result;
}
