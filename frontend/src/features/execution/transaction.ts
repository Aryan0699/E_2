import { decodeFunctionData, erc20Abi, formatUnits, getAddress, isAddressEqual, getContractAddress } from 'viem';

import type { Hex, SimulationSummary, TokenChange, TransactionRequest } from './types.js';

/** The parameters for the wallet (Wagmi `sendTransaction`): the request unchanged, decimal strings as bigint. */
export interface SendParameters {
  readonly account: Hex;
  readonly chainId: number;
  readonly to: Hex;
  readonly value: bigint;
  readonly data: Hex;
  readonly gas?: bigint;
  readonly nonce?: number;
  readonly maxFeePerGas?: bigint;
  readonly maxPriorityFeePerGas?: bigint;
}

/**
 * Converts a request without changing it: anything the backend did not fix (gas, nonce, fees) is left to the
 * wallet. The backend checks the mined transaction against the request, so altering a field fails the step.
 */
export function toSendParameters(request: TransactionRequest): SendParameters {
  return {
    account: getAddress(request.from),
    chainId: request.chainId,
    to: getAddress(request.to),
    value: BigInt(request.value),
    data: request.data as Hex,
    ...(request.gas === undefined ? {} : { gas: BigInt(request.gas) }),
    ...(request.nonce === undefined ? {} : { nonce: Number(request.nonce) }),
    ...(request.maxFeePerGas === undefined ? {} : { maxFeePerGas: BigInt(request.maxFeePerGas) }),
    ...(request.maxPriorityFeePerGas === undefined ? {} : { maxPriorityFeePerGas: BigInt(request.maxPriorityFeePerGas) }),
  };
}

/** What one request does, for the review screen. Decoded from the request itself, never taken on trust. */
export type RequestDescription =
  | { readonly kind: 'native_transfer'; readonly to: string; readonly amount: string }
  | {
    readonly kind: 'token_transfer';
    readonly token: string;
    readonly to: string;
    /** Formatted with the token's decimals when the simulation knows them; otherwise raw units. */
    readonly amount: string;
    readonly symbol: string | null;
  }
  | { readonly kind: 'contract_call'; readonly to: string; readonly amount: string; readonly selector: string }
  /** A call to the CREATE2 factory: the address is computed here from the request's own bytes. */
  | { readonly kind: 'contract_deploy'; readonly creates: string; readonly amount: string };

/** The deterministic CREATE2 deployment proxy core deploys every contract through. */
const CREATE2_FACTORY = '0x4e59b44847b379578588920ca78fbf26c0b4956c';

export function describeRequest(request: TransactionRequest, simulation: SimulationSummary | null): RequestDescription {
  const native = `${formatUnits(BigInt(request.value), 18)} ETH`;
  if (request.data === '0x') return { kind: 'native_transfer', to: getAddress(request.to), amount: native };
  if (request.to.toLowerCase() === CREATE2_FACTORY && /^0x[0-9a-fA-F]{66,}$/.test(request.data)) {
    const creates = getContractAddress({
      opcode: 'CREATE2', from: CREATE2_FACTORY, salt: `0x${request.data.slice(2, 66)}`, bytecode: `0x${request.data.slice(66)}`,
    });
    return { kind: 'contract_deploy', creates, amount: native };
  }
  try {
    const decoded = decodeFunctionData({ abi: erc20Abi, data: request.data as Hex });
    if (decoded.functionName === 'transfer' && BigInt(request.value) === 0n) {
      const [recipient, amount] = decoded.args;
      const token = tokenInfo(simulation, request.to);
      return {
        kind: 'token_transfer',
        token: getAddress(request.to),
        to: getAddress(recipient),
        amount: token?.decimals == null ? `${amount} units` : formatUnits(amount, token.decimals),
        symbol: token?.symbol ?? null,
      };
    }
  } catch {
    // Not an ERC-20 call: shown as a contract call below.
  }
  return { kind: 'contract_call', to: getAddress(request.to), amount: native, selector: request.data.slice(0, 10) };
}

function tokenInfo(simulation: SimulationSummary | null, token: string): TokenChange | undefined {
  const all = [...(simulation?.total.tokenChanges ?? []), ...(simulation?.steps.flatMap((step) => step.tokenChanges) ?? [])];
  return all.find((change) => isAddressEqual(change.token as Hex, token as Hex));
}

/** A signed wei amount as ETH, e.g. "-0.1000210 ETH". */
export function formatSignedEth(wei: string): string {
  const value = BigInt(wei);
  const sign = value < 0n ? '-' : value > 0n ? '+' : '';
  return `${sign}${formatUnits(value < 0n ? -value : value, 18)} ETH`;
}

/** A signed token amount with its decimals and symbol when known. */
export function formatTokenChange(change: TokenChange): string {
  const value = BigInt(change.change);
  const sign = value < 0n ? '-' : value > 0n ? '+' : '';
  const magnitude = value < 0n ? -value : value;
  const amount = change.decimals === null ? `${magnitude} units` : formatUnits(magnitude, change.decimals);
  return `${sign}${amount} ${change.symbol ?? shortAddress(change.token)}`;
}

export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}
