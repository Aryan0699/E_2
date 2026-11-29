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

  // Canonical Uniswap V3 SwapRouter02 exactInputSingle tuple. The token and amount are
  // decoded from calldata, not trusted from model-supplied labels or side metadata.
  if (step.call.function_name === 'exactInputSingle'
    && step.call.input_types.length === 1
    && step.call.input_types[0] === '(address,address,uint24,address,uint256,uint256,uint160)'
    && step.call.parameter_tags[0] === 'swap_exact_input_single') {
    const tuple = args[0];
    if (!Array.isArray(tuple) || tuple.length !== 7) throw new Error('Invalid exactInputSingle tuple');
    const tokenIn = String(tuple[0]).toLowerCase();
    const amountIn = String(tuple[4]);
    if (!/^0x[0-9a-f]{40}$/.test(tokenIn) || !/^[1-9][0-9]*$/.test(amountIn)) {
      throw new Error('Invalid exactInputSingle token or amount');
    }
    if (BigInt(step.value) > 0n) {
      // Native ETH input is carried as msg.value while the router calldata uses WETH.
      // Count it once as native spending, and ensure the two representations agree.
      if (step.value !== amountIn) throw new Error('Native swap value does not match amountIn');
    } else {
      result.spending.push({ asset: { kind: 'erc20', token: tokenIn }, amount: amountIn });
    }
    return result;
  }

  // ERC-20 approve is an allowance grant, not a transfer, but the granted amount
  // is still bounded by the token's per-transaction spending limit.
  if (step.call.function_name === 'approve'
    && step.call.input_types.join(',') === 'address,uint256'
    && step.call.parameter_tags.join(',') === 'spender_address,approval_amount') {
    const spender = String(args[0]).toLowerCase();
    const amount = String(args[1]);
    if (!/^0x[0-9a-f]{40}$/.test(spender) || !/^(0|[1-9][0-9]*)$/.test(amount)) {
      throw new Error('Invalid approve spender or amount');
    }
    // Zero allowance removes spending permission, including for a blocked spender.
    if (amount === '0') return result;
    result.recipients.push(spender);
    result.spending.push({ asset: { kind: 'erc20', token: step.to.toLowerCase() }, amount });
    return result;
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
