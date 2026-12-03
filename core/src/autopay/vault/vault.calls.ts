// vault.calls.ts
// Pure mapping between an Autopay ticket step and the AutopayVault call that performs it. No I/O.
//
// An Autopay ticket is built and checked as if the VAULT sends the transfer (account = vault address): that is where
// the funds really come from, so simulation, policy (mapped to the vault owner) and the reviewer all see the true
// payment. On chain, the executor key sends `vault.executeAutopay(token, to, amount, ticketRef)` instead. These helpers
// do that translation, identically for the sender (executor), the router (eligibility) and the verifier.

import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  stringToHex,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { formatAbiItem } from 'viem/utils';
import type { TransactionRequest } from '../../domain/transaction-request.js';
import { vaultArtifact } from './vault.artifact.js';

export interface VaultTransfer {
  /** address(0) for the chain's native currency, else the ERC-20 contract. */
  readonly token: Address;
  readonly to: Address;
  readonly amount: bigint;
}

/** What a step must look like to be paid from a vault: a plain native transfer or an exact ERC-20 transfer(). */
export function transferOf(step: { readonly to: string; readonly value: string; readonly data: string }): VaultTransfer | undefined {
  if (!/^0x[0-9a-fA-F]{40}$/.test(step.to) || !/^(0|[1-9]\d{0,77})$/.test(step.value) || !/^0x([0-9a-fA-F]{2})*$/.test(step.data)) {
    return undefined;
  }
  const value = BigInt(step.value);
  const data = step.data.toLowerCase();
  if (data === '0x') {
    if (value <= 0n) return undefined;
    return { token: zeroAddress, to: step.to.toLowerCase() as Address, amount: value };
  }
  if (value !== 0n) return undefined;
  try {
    const decoded = decodeFunctionData({ abi: erc20Abi, data: data as Hex });
    if (decoded.functionName !== 'transfer') return undefined;
    const [to, amount] = decoded.args as readonly [Address, bigint];
    if (amount <= 0n) return undefined;
    // Re-encode and compare: no trailing bytes or alternative encodings slip through.
    if (encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }).toLowerCase() !== data) return undefined;
    return { token: step.to.toLowerCase() as Address, to: to.toLowerCase() as Address, amount };
  } catch {
    return undefined;
  }
}

/**
 * Binds an on-chain payment to the exact checked request: emitted in `Executed(..., ticketRef)` so the owner's
 * timeline links every vault payment back to its ticket step.
 */
export function ticketRefOf(request: Pick<TransactionRequest, 'chainId' | 'from' | 'to' | 'value' | 'data' | 'stepIndex'>, ticketId: string): Hex {
  return keccak256(stringToHex([
    'autopay-ticket/v1', ticketId, String(request.stepIndex), String(request.chainId),
    request.from.toLowerCase(), request.to.toLowerCase(), request.value, request.data.toLowerCase(),
  ].join('|')));
}

export function encodeExecute(transfer: VaultTransfer, ticketRef: Hex): Hex {
  return encodeFunctionData({
    abi: vaultArtifact().abi,
    functionName: 'executeAutopay',
    args: [transfer.token, transfer.to, transfer.amount, ticketRef],
  });
}

/**
 * The transaction the executor actually sends for a vault-sourced ticket step: executor → vault.executeAutopay(...).
 * Undefined when the step is not a vault transfer. Fixed gas/fee fields of the original request are not carried over
 * (they were estimated for a different call).
 */
export function vaultTransactionFor(
  request: TransactionRequest,
  ticketId: string,
  executor: string,
): TransactionRequest | undefined {
  const transfer = transferOf(request);
  if (!transfer) return undefined;
  return {
    stepIndex: request.stepIndex,
    chainId: request.chainId,
    from: executor.toLowerCase(),
    to: request.from.toLowerCase(),
    value: '0',
    data: encodeExecute(transfer, ticketRefOf(request, ticketId)),
  } as TransactionRequest;
}

let selectors: Map<string, string> | undefined;
function errorBySelector(): Map<string, string> {
  selectors ??= new Map(vaultArtifact().abi.filter((i) => i.type === 'error')
    .map((i) => [toFunctionSelector(formatAbiItem(i)).toLowerCase(), (i as { name: string }).name]));
  return selectors;
}

/** Stable reason code for a vault revert, e.g. "vault_recipient_not_allowed". */
export function vaultRevertCode(error: unknown): string | undefined {
  let name: string | undefined;
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) name = revert.data?.errorName;
    if (!name) {
      const raw = error.walk((e) => typeof (e as { data?: unknown }).data === 'string') as { data?: string } | null;
      if (raw?.data && /^0x[0-9a-f]{8}/i.test(raw.data)) {
        try { name = decodeErrorResult({ abi: vaultArtifact().abi, data: raw.data as Hex }).errorName; } catch { /* unknown */ }
      }
    }
  }
  if (!name) {
    // e.g. "execution reverted: custom error 0x6ee9124e: 0000…": match the selector against the vault's errors.
    const text = `${String((error as Error)?.message ?? '')} ${String((error as { details?: string })?.details ?? '')}`;
    const selector = /custom error (0x[0-9a-f]{8})/i.exec(text)?.[1]?.toLowerCase();
    if (selector) name = errorBySelector().get(selector);
  }
  return name ? `vault_${name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}` : undefined;
}

/**
 * Verifier hook (both processes): for an Autopay ticket whose request is sent from an active vault, the transaction
 * that must be on chain is executor → vault.executeAutopay(...) for exactly that request. Anything else is unchanged.
 */
export function autopayExpectedTransaction(
  lookup: (chainId: number, vaultAddress: string) => { readonly executorAddress: string } | undefined,
): (input: { readonly request: TransactionRequest; readonly ticketId?: string; readonly executionMode?: 'wallet' | 'autopay' }) => TransactionRequest | undefined {
  return (input) => {
    if (input.executionMode !== 'autopay' || !input.ticketId) return undefined;
    const vault = lookup(input.request.chainId, input.request.from);
    if (!vault) return undefined;
    return vaultTransactionFor(input.request, input.ticketId, vault.executorAddress);
  };
}
