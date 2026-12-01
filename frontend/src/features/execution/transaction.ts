import { decodeFunctionData, encodeFunctionData, erc20Abi, formatUnits, getAddress, isAddressEqual, maxUint256, parseAbi, getContractAddress } from 'viem';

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
  | { readonly kind: 'token_transfer_from'; readonly token: string; readonly from: string; readonly to: string; readonly amount: string; readonly symbol: string | null }
  | { readonly kind: 'token_approval'; readonly token: string; readonly spender: string; readonly amount: string; readonly symbol: string | null; readonly unlimited: boolean }
  | { readonly kind: 'token_swap'; readonly to: string; readonly recipient: string; readonly tokenIn: string; readonly tokenOut: string; readonly amount: string; readonly inputSymbol: string | null; readonly minimumOutput: string; readonly outputSymbol: string | null }
  | { readonly kind: 'weth_deposit' | 'weth_withdraw'; readonly amount: string }
  | { readonly kind: 'contract_call'; readonly to: string; readonly amount: string; readonly selector: string }
  /** A call to the CREATE2 factory: the address is computed here from the request's own bytes. */
  | { readonly kind: 'contract_deploy'; readonly creates: string; readonly amount: string };

/** The deterministic CREATE2 deployment proxy core deploys every contract through. */
const CREATE2_FACTORY = '0x4e59b44847b379578588920ca78fbf26c0b4956c';

// Matches the chain/address pair in the application's token registry.
const MAINNET_WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const reviewAbi = [...erc20Abi, ...parseAbi(['function deposit() payable', 'function withdraw(uint256)',
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)'])] as const;

export function describeRequest(request: TransactionRequest, simulation: SimulationSummary | null): RequestDescription {
  const value = BigInt(request.value);
  const native = `${formatUnits(value, 18)} ETH`;
  const to = getAddress(request.to);
  if (request.data === '0x') return { kind: 'native_transfer', to, amount: native };
  if (request.to.toLowerCase() === CREATE2_FACTORY && /^0x[0-9a-fA-F]{66,}$/.test(request.data)) {
    const creates = getContractAddress({
      opcode: 'CREATE2', from: CREATE2_FACTORY, salt: `0x${request.data.slice(2, 66)}`, bytecode: `0x${request.data.slice(66)}`,
    });
    return { kind: 'contract_deploy', creates, amount: native };
  }
  const unknown: RequestDescription = { kind: 'contract_call', to, amount: native, selector: request.data.slice(0, 10) };
  try {
    const decoded = decodeFunctionData({ abi: reviewAbi, data: request.data as Hex });
    if (encodeFunctionData({ abi: reviewAbi, ...decoded }) !== request.data.toLowerCase()) return unknown;
    if (decoded.functionName === 'exactInputSingle') {
      const swap = decoded.args[0];
      const input = tokenInfo(simulation, swap.tokenIn);
      const output = tokenInfo(simulation, swap.tokenOut);
      return { kind: 'token_swap', to, recipient: getAddress(swap.recipient), tokenIn: swap.tokenIn, tokenOut: swap.tokenOut,
        amount: value > 0n ? formatUnits(swap.amountIn, 18) : input?.decimals == null ? `${swap.amountIn} units` : formatUnits(swap.amountIn, input.decimals),
        inputSymbol: value > 0n ? 'ETH' : input?.symbol ?? null,
        minimumOutput: output?.decimals == null ? `${swap.amountOutMinimum} units` : formatUnits(swap.amountOutMinimum, output.decimals), outputSymbol: output?.symbol ?? null };
    }
    const weth = (request.chainId === 1 && to.toLowerCase() === MAINNET_WETH)
      || (request.chainId === 11155111 && to.toLowerCase() === '0xfff9976782d46cc05630d1f6ebab18b2324d6b14');
    if (weth && decoded.functionName === 'deposit') return { kind: 'weth_deposit', amount: native };
    if (value !== 0n) return unknown;
    if (weth && decoded.functionName === 'withdraw') {
      return { kind: 'weth_withdraw', amount: `${formatUnits(decoded.args[0], 18)} WETH` };
    }
    const metadata = tokenInfo(simulation, to);
    const symbol = weth ? 'WETH' : metadata?.symbol ?? null;
    const decimals = weth ? 18 : metadata?.decimals;
    const format = (amount: bigint) => decimals == null ? `${amount} units` : formatUnits(amount, decimals);
    switch (decoded.functionName) {
      case 'transfer': {
        const [recipient, amount] = decoded.args;
        return { kind: 'token_transfer', token: to, to: getAddress(recipient), amount: format(amount), symbol };
      }
      case 'transferFrom': {
        const [owner, recipient, amount] = decoded.args;
        return { kind: 'token_transfer_from', token: to, from: getAddress(owner), to: getAddress(recipient), amount: format(amount), symbol };
      }
      case 'approve': {
        const [spender, amount] = decoded.args;
        return { kind: 'token_approval', token: to, spender: getAddress(spender), amount: format(amount), symbol, unlimited: amount === maxUint256 };
      }
    }
  } catch {
    // Malformed calldata stays a generic call.
  }
  return unknown;
}

export function tokenInfo(simulation: SimulationSummary | null, token: string): TokenChange | undefined {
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

/** Round for display without converting large amounts to floating point. */
export function compactAmount(amount: string): string {
  const match = /^([+-]?)(\d+)\.(\d{7,})(.*)$/.exec(amount);
  if (!match) return amount;
  const [, sign = '', whole = '0', fraction = '', suffix = ''] = match;
  const scale = 6;
  const rounded = BigInt(whole + fraction.slice(0, scale)) + (fraction[scale]! >= '5' ? 1n : 0n);
  if (rounded === 0n) {
    const first = fraction.search(/[1-9]/);
    if (first === -1) return amount;
    const significant = fraction.slice(first);
    const units = BigInt(significant.slice(0, 3).padEnd(3, '0')) + ((significant[3] ?? '0') >= '5' ? 1n : 0n);
    const scientific = units === 1000n ? `1e-${first}` : `${formatUnits(units, 2)}e-${first + 1}`;
    return `≈ ${sign}${scientific}${suffix}`;
  }
  return `≈ ${sign}${formatUnits(rounded, scale)}${suffix}`;
}
