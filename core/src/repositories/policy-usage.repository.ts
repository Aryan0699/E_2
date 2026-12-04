export interface TransactionHistoryReader {
  sumSince(input: { readonly userId: string; readonly walletAddress: string; readonly chainId: number; readonly asset: string; readonly fromNs: bigint; readonly toNs: bigint }): bigint;
  sumAcrossWalletsSince(input: { readonly userId: string; readonly chainId: number; readonly asset: string; readonly fromNs: bigint; readonly toNs: bigint }): bigint;
}
