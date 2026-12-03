import { useCallback } from "react";
import { erc20Abi, type Abi, type Address, type Hex, type TransactionReceipt } from "viem";
import { useChainId, usePublicClient, useSendTransaction, useSwitchChain, useWriteContract } from "wagmi";

import type { TokenMeta } from "./format";
import { NATIVE, nativeMeta } from "./format";

/**
 * Every Autopay change of the HARD policy, and every deposit/withdrawal, is a transaction the user signs in their own
 * wallet. This hook only asks the wallet and waits for the receipt; it never signs anything itself.
 */
export function useVaultWallet(chainId: number) {
  const connectedChain = useChainId();
  const client = usePublicClient({ chainId });
  const switchChain = useSwitchChain();
  const send = useSendTransaction();
  const write = useWriteContract();

  const ensureChain = useCallback(async () => {
    if (connectedChain !== chainId) await switchChain.mutateAsync({ chainId });
  }, [connectedChain, chainId, switchChain]);

  const receipt = useCallback(async (hash: Hex): Promise<TransactionReceipt> => {
    if (!client) throw new Error("No RPC configured for this network in the app.");
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error("The transaction reverted on chain. Nothing changed.");
    return r;
  }, [client]);

  /** Sends a raw transaction (no `to` = contract deployment) and waits for it. */
  const sendTx = useCallback(async (tx: { to?: Address; data?: Hex; value?: bigint }) => {
    await ensureChain();
    const hash = await send.mutateAsync({ chainId, ...tx } as never);
    return { hash, receipt: await receipt(hash) };
  }, [ensureChain, send, chainId, receipt]);

  /** Calls a function on a contract from the user's wallet and waits for it. */
  const call = useCallback(async (address: Address, abi: Abi, functionName: string, args: readonly unknown[], value?: bigint) => {
    await ensureChain();
    const hash = await write.mutateAsync({ chainId, address, abi, functionName, args, ...(value ? { value } : {}) } as never);
    return { hash, receipt: await receipt(hash) };
  }, [ensureChain, write, chainId, receipt]);

  /** Approve + deposit an ERC-20 (two wallet prompts), or a payable ETH deposit (one). */
  const deposit = useCallback(async (vault: Address, abi: Abi, token: string, base: bigint) => {
    if (base <= 0n) return;
    if (token === NATIVE) {
      await call(vault, abi, "deposit", [NATIVE, base], base);
      return;
    }
    await call(token as Address, erc20Abi as Abi, "approve", [vault, base]);
    await call(vault, abi, "deposit", [token, base]);
  }, [call]);

  const tokenMeta = useCallback(async (token: string): Promise<TokenMeta> => {
    if (token === NATIVE) return nativeMeta(chainId);
    if (!client) throw new Error("No RPC configured for this network in the app.");
    try {
      const [symbol, decimals] = await Promise.all([
        client.readContract({ address: token as Address, abi: erc20Abi, functionName: "symbol" }),
        client.readContract({ address: token as Address, abi: erc20Abi, functionName: "decimals" }),
      ]);
      return { address: token.toLowerCase(), symbol, decimals };
    } catch {
      throw new Error(`${token} does not look like an ERC-20 token on this network.`);
    }
  }, [client, chainId]);

  return { sendTx, call, deposit, tokenMeta, busy: send.isPending || write.isPending || switchChain.isPending };
}
