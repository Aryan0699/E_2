import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  http,
  parseAbi,
  parseUnits,
  type Address,
} from 'viem';
import { z } from 'zod';
import { claimSwapContinuation, failSwapContinuation, finishSwapContinuation, saveSwapContinuation, type SwapContinuationResult } from '../../repositories/swap-continuations.repository.js';
import { getExecutionTicket, listTicketSteps } from '../../repositories/execution-tickets/index.js';
import { currentCallHost } from '../host_context.js';
import type { OrchestratorResult } from '../../orchestrator/index.js';
import { lookupToken, SWAP_CONTRACTS } from './lookup_token.js';
import { proposeTransaction } from './propose_transaction.js';
import type { ExecutionAccount } from '../../simulator/index.js';
import type { ToolContext } from '../define_tool.js';
import { ToolError, throwIfAborted } from '../utils/errors.js';

const TokenSymbol = z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9]+$/);
export const SwapTokensSchema = z.object({
  tokenIn: TokenSymbol.describe('Input token symbol from lookup_token. Use ETH for native Ether.'),
  tokenOut: TokenSymbol.describe('Output ERC-20 token symbol from lookup_token. Native ETH output is not supported in v1.'),
  amountIn: z.string().trim().regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/, 'Use a positive decimal amount as a string.'),
  slippageBps: z.number().int().min(1).max(500).default(50).describe('Maximum slippage in basis points; defaults to 50 (0.5%).'),
}).strict();
export type SwapTokensInput = z.infer<typeof SwapTokensSchema>;

const FACTORY_ABI = parseAbi(['function getPool(address tokenA,address tokenB,uint24 fee) view returns (address pool)']);
const QUOTER_ABI = parseAbi(['function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)']);
const ROUTER_ABI = parseAbi(['function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)']);
const ERC20_ABI = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
]);

const FEE_TIERS = [500, 3000, 10000] as const;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;

export interface SwapTokensRuntime {
  readonly getAccount: () => ExecutionAccount | undefined | Promise<ExecutionAccount | undefined>;
  readonly getChainId: () => number | undefined | Promise<number | undefined>;
  readonly getRpcUrl: (chainId: number) => string | undefined;
}
let runtime: SwapTokensRuntime | undefined;
export function configureSwapTokensRuntime(value: SwapTokensRuntime): void { runtime = value; }
export function resetSwapTokensRuntimeForTests(): void { runtime = undefined; }

/** Deterministic Uniswap V3 exact-input, single-hop proposal builder. It never signs or broadcasts. */
export async function swapTokens(raw: SwapTokensInput, ctx: ToolContext = {}) {
  try {
    return await prepareSwapTokens(raw, ctx);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if (ctx.signal?.aborted) throw error;
    throw new ToolError('UPSTREAM_ERROR', 'Swap preparation failed while reading chain state or obtaining a quote.', { cause: error });
  }
}

async function prepareSwapTokens(
  raw: SwapTokensInput,
  ctx: ToolContext,
  continuation?: { ticketId: string; claimId: string; confirmedBlock: bigint },
) {
  const parsed = SwapTokensSchema.safeParse(raw);
  if (!parsed.success) throw new ToolError('INVALID_INPUT', 'Invalid swap parameters.', { cause: parsed.error });
  if (!runtime) throw new ToolError('INTERNAL_ERROR', 'swap_tokens is not configured on this server.');
  throwIfAborted(ctx.signal);

  const account = await runtime.getAccount();
  const chainId = await runtime.getChainId();
  if (!account || !chainId) throw new ToolError('INVALID_INPUT', 'Connect a wallet and select a chain before swapping.');
  if (account.type !== 'eoa') throw new ToolError('INVALID_INPUT', 'Uniswap V3 swaps currently support EOA wallets only.');
  const rpcUrl = runtime.getRpcUrl(chainId);
  if (!rpcUrl) throw new ToolError('ASSET_NOT_FOUND', `Swaps are not configured for chain ${chainId}.`);

  const inputIsNative = parsed.data.tokenIn.toUpperCase() === 'ETH';
  if (parsed.data.tokenOut.toUpperCase() === 'ETH') {
    throw new ToolError('INVALID_INPUT', 'Native ETH output is not supported in swap_tokens v1.');
  }
  if (!inputIsNative && parsed.data.tokenIn.toUpperCase() === parsed.data.tokenOut.toUpperCase()) {
    throw new ToolError('INVALID_INPUT', 'Input and output tokens must be different.');
  }

  const inputToken = inputIsNative
    ? { symbol: 'ETH', address: lookupToken('WETH', chainId).address, decimals: 18 }
    : lookupToken(parsed.data.tokenIn, chainId);
  const outputToken = lookupToken(parsed.data.tokenOut, chainId);
  const tokenIn = inputToken.address as Address;
  const tokenOut = outputToken.address as Address;
  if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) throw new ToolError('INVALID_INPUT', 'Input and output tokens resolve to the same contract.');
  let amountIn: bigint;
  try { amountIn = parseUnits(parsed.data.amountIn, inputToken.decimals); }
  catch { throw new ToolError('INVALID_INPUT', `${inputToken.symbol} supports at most ${inputToken.decimals} decimal places.`); }
  if (amountIn <= 0n) throw new ToolError('INVALID_INPUT', 'amountIn must be greater than zero.');
  if (amountIn > (2n ** 256n - 1n)) throw new ToolError('INVALID_INPUT', 'amountIn exceeds the uint256 transaction limit.');

  const contracts = (symbol: string) => SWAP_CONTRACTS.find((item) => item.chainId === chainId && item.symbol === symbol)?.address as Address | undefined;
  const factory = contracts('UNISWAP_V3_FACTORY');
  const quoter = contracts('QUOTERV2');
  const router = contracts('SWAPROUTER02');
  if (!factory || !quoter || !router) throw new ToolError('ASSET_NOT_FOUND', `Uniswap V3 deployments are not configured for chain ${chainId}.`);

  const chain = defineChain({ id: chainId, name: `EVM chain ${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const client = createPublicClient({ chain, transport: http(rpcUrl, { timeout: 15_000 }) });
  const connectedChainId = await client.getChainId();
  if (connectedChainId !== chainId) throw new ToolError('UPSTREAM_ERROR', `The configured RPC reports chain ${connectedChainId}, but the connected wallet is on ${chainId}.`);
  // Pin all discovery, balance, allowance and quote reads to one block.
  const quoteBlock = await client.getBlockNumber();
  if (continuation && quoteBlock < continuation.confirmedBlock) {
    throw new ToolError('UPSTREAM_ERROR', 'The quote RPC has not reached the approval confirmation block yet.');
  }
  const owner = account.address as Address;
  if (inputIsNative) {
    const balance = await client.getBalance({ address: owner, blockNumber: quoteBlock });
    if (balance < amountIn) throw new ToolError('INSUFFICIENT_FUNDS', 'The connected wallet does not have enough ETH for this swap amount.');
  } else {
    const balance = await client.readContract({ address: tokenIn, abi: ERC20_ABI, functionName: 'balanceOf', args: [owner], blockNumber: quoteBlock });
    if (balance < amountIn) throw new ToolError('INSUFFICIENT_FUNDS', `Insufficient ${inputToken.symbol} balance for this swap.`);
  }

  let best: { fee: number; amountOut: bigint } | undefined;
  for (const fee of FEE_TIERS) {
    throwIfAborted(ctx.signal);
    const pool = await client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'getPool', args: [tokenIn, tokenOut, fee], blockNumber: quoteBlock });
    if (pool.toLowerCase() === ZERO_ADDRESS.toLowerCase()) continue;
    try {
      const quote = await client.simulateContract({
        account: owner, address: quoter, abi: QUOTER_ABI, functionName: 'quoteExactInputSingle',
        args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
        blockNumber: quoteBlock,
      });
      const amountOut = quote.result[0];
      if (!best || amountOut > best.amountOut) best = { fee, amountOut };
    } catch {
      // A pool may exist but be unable to quote this amount (e.g. insufficient active liquidity).
    }
  }
  if (!best) throw new ToolError('UPSTREAM_ERROR', 'No supported Uniswap V3 pool could quote this token pair and amount.');
  const amountOutMinimum = best.amountOut * BigInt(10_000 - parsed.data.slippageBps) / 10_000n;
  if (amountOutMinimum <= 0n) throw new ToolError('INVALID_INPUT', 'The quoted output is too small for the selected slippage tolerance.');

  throwIfAborted(ctx.signal);
  if (!inputIsNative) {
    const allowance = await client.readContract({ address: tokenIn, abi: ERC20_ABI, functionName: 'allowance', args: [owner, router], blockNumber: quoteBlock });
    if (allowance < amountIn) {
      if (continuation) throw new ToolError('INVALID_INPUT', 'The confirmed approval no longer covers this swap. Review the allowance before requesting another swap.');
      const approvalData = encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [router, amountIn] });
      const approval = await proposeTransaction({ chainId, account, steps: [{
        kind: 'contract_call', to: tokenIn, value: '0', data: approvalData,
        call: { function_name: 'approve', input_types: ['address', 'uint256'], parameter_tags: ['spender_address', 'approval_amount'] },
      }] }, ctx, (result) => {
        if (result.status === 'awaiting_signature') saveSwapContinuation(result.ticketId, parsed.data);
      });
      if (approval.status !== 'awaiting_signature') return { status: 'approval_blocked' as const, approval };
      return {
        status: 'approval_required' as const,
        approval: { ticketId: approval.ticketId, stepCount: approval.stepCount },
        message: 'Approve this exact token amount for the configured Uniswap SwapRouter02. After confirmation, the app prepares a fresh swap proposal automatically. Review and sign that separate swap transaction.',
      };
    }
  }

  const swapData = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: 'exactInputSingle',
    args: [{ tokenIn, tokenOut, fee: best.fee, recipient: owner, amountIn, amountOutMinimum, sqrtPriceLimitX96: 0n }],
  });
  const proposal = await proposeTransaction({ chainId, account, steps: [{
    kind: 'contract_call', to: router, value: inputIsNative ? amountIn.toString() : '0', data: swapData,
    call: { function_name: 'exactInputSingle', input_types: ['(address,address,uint24,address,uint256,uint256,uint160)'], parameter_tags: ['swap_exact_input_single'] },
  }] }, ctx, continuation ? (result) => {
    finishSwapContinuation(continuation.ticketId, continuation.claimId, continuationResult(result));
  } : undefined);
  return {
    status: proposal.status,
    proposal,
    quote: {
      tokenIn: inputToken.symbol,
      tokenOut: outputToken.symbol,
      amountIn: parsed.data.amountIn,
      quotedAmountOut: formatUnitsSafe(best.amountOut, outputToken.decimals),
      minimumAmountOut: formatUnitsSafe(amountOutMinimum, outputToken.decimals),
      slippageBps: parsed.data.slippageBps,
      poolFee: best.fee,
      quoteBlock: quoteBlock.toString(),
    },
    message: proposal.status === 'awaiting_signature'
      ? 'The swap passed simulation and policy checks. Review its proposal in your wallet.'
      : proposal.status === 'simulation_failed' && proposal.errorCode === 'STATE_READ_FAILED'
        ? 'The simulator could not read the required chain state. Swap preparation stopped.'
        : 'Swap preparation stopped. See the returned proposal status and failure code.',
  };
}

export const ContinueSwapSchema = z.object({ approvalTicketId: z.uuid() }).strict();

function continuationResult(result: OrchestratorResult): SwapContinuationResult {
  if (result.status === 'awaiting_signature') return { status: 'ready', ticketId: result.ticketId };
  const reason = 'reasonCode' in result ? result.reasonCode : 'errorCode' in result ? result.errorCode : result.status;
  return { status: 'failed', message: `Swap preparation stopped (${reason ?? result.status}). Review the failure details.` };
}

/** Resume only the saved request, for its original owner, wallet, and chain. */
export async function continueSwap(raw: z.infer<typeof ContinueSwapSchema>, ctx: ToolContext = {}): Promise<SwapContinuationResult> {
  const { approvalTicketId } = ContinueSwapSchema.parse(raw);
  const caller = currentCallHost();
  const ticket = getExecutionTicket(approvalTicketId);
  if (!caller || !ticket || ticket.userId !== caller.userId || ticket.sessionId !== caller.chatSessionId
    || ticket.account.address.toLowerCase() !== caller.walletAddress?.toLowerCase()
    || ticket.chainId !== caller.walletChainId) {
    throw new ToolError('INVALID_INPUT', 'Swap approval not found for this wallet and chain.');
  }
  if (ticket.status !== 'succeeded') throw new ToolError('INVALID_INPUT', 'The approval must be confirmed before preparing the swap.');
  const steps = listTicketSteps(ticket.id);
  if (steps.length !== 1 || steps[0]?.status !== 'confirmed' || !steps[0].blockNumber) {
    throw new ToolError('INVALID_INPUT', 'The approval confirmation could not be verified.');
  }
  const claim = claimSwapContinuation(ticket.id);
  if (!claim) throw new ToolError('INVALID_INPUT', 'This ticket has no saved swap request.');
  if (claim.result) return claim.result;
  const { claimId, input } = claim;
  try {
    const result = await prepareSwapTokens(input, ctx, {
      ticketId: ticket.id, claimId, confirmedBlock: BigInt(steps[0].blockNumber),
    });
    // The recording callback already saved the result atomically with the child ticket.
    return continuationResult(result.proposal!);
  } catch (error) {
    const message = error instanceof ToolError
      ? `${error.message} (${error.code})`
      : 'Could not prepare the swap after approval.';
    failSwapContinuation(ticket.id, claimId, message);
    if (error instanceof ToolError) throw error;
    throwIfAborted(ctx.signal);
    throw new ToolError('UPSTREAM_ERROR', 'Could not prepare the swap after approval.', { cause: error });
  }
}

function formatUnitsSafe(value: bigint, decimals: number): string {
  const whole = value / (10n ** BigInt(decimals));
  const fraction = (value % (10n ** BigInt(decimals))).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}
