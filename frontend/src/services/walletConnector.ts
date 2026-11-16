/** Integration boundary for a future injected/EIP-1193 or WalletConnect EOA connector.
 * No private key handling or signing implementation belongs in the AI agent.
 */
import type { ApiRequestOptions, Proposal } from "../types";
export interface WalletAccount {
  address: `0x${string}`;
  chainId: number;
}
export interface UnsignedTransaction {
  from: `0x${string}`;
  to: `0x${string}`;
  chainId: number;
  value: string;
  data: `0x${string}`;
  gasLimit?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
}
export interface WalletConnector {
  connect(): Promise<WalletAccount>;
  disconnect(): Promise<void>;
  getAccount(): Promise<WalletAccount | null>;
  switchChain(chainId: number): Promise<void>;
  /** The connector must display the final EOA approval prompt. Never auto-sign. */
  requestTransactionSignature(
    transaction: UnsignedTransaction,
  ): Promise<`0x${string}`>;
  onAccountChanged(
    listener: (account: WalletAccount | null) => void,
  ): () => void;
}
export interface TransactionBackend {
  prepare(
    proposal: Proposal,
    options?: ApiRequestOptions,
  ): Promise<UnsignedTransaction>;
  simulate(
    transaction: UnsignedTransaction,
    options?: ApiRequestOptions,
  ): Promise<{ passed: boolean; warnings: string[] }>;
  broadcastAuthorized(
    transaction: UnsignedTransaction,
    signature: `0x${string}`,
    options: ApiRequestOptions & { idempotencyKey: string },
  ): Promise<{ hash: `0x${string}` }>;
  trackConfirmation(
    hash: `0x${string}`,
    options?: ApiRequestOptions,
  ): Promise<{
    status: "pending" | "confirmed" | "failed";
    confirmations: number;
  }>;
}
