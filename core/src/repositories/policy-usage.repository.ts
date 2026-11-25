export interface SpendingKey {
  readonly userId: string;
  readonly walletAddress: string;
  readonly chainId: number;
  readonly asset: string;
  /** UTC date in YYYY-MM-DD form. */
  readonly date: string;
}

export interface TransactionHistoryReader {
  sumSince(input: { readonly userId: string; readonly walletAddress: string; readonly chainId: number; readonly asset: string; readonly fromNs: bigint; readonly toNs: bigint }): bigint;
  sumAcrossWalletsSince(input: { readonly userId: string; readonly chainId: number; readonly asset: string; readonly fromNs: bigint; readonly toNs: bigint }): bigint;
}

export interface PolicyUsageRepository {
  getCommitted(key: SpendingKey): bigint;
  addCommitted(key: SpendingKey, amount: bigint): void;
}

/**
 * Process-local reference repository. A production multi-process deployment
 * should replace this with a transactional application database repository.
 */
export class InMemoryPolicyUsageRepository implements PolicyUsageRepository {
  readonly #committed = new Map<string, bigint>();

  getCommitted(key: SpendingKey): bigint {
    return this.#committed.get(serialize(key)) ?? 0n;
  }

  addCommitted(key: SpendingKey, amount: bigint): void {
    if (amount < 0n) throw new Error('committed spending cannot be negative');
    const serialized = serialize(key);
    this.#committed.set(serialized, (this.#committed.get(serialized) ?? 0n) + amount);
  }
}

function serialize(key: SpendingKey): string {
  return JSON.stringify([key.userId, key.walletAddress.toLowerCase(), key.chainId, key.asset.toLowerCase(), key.date]);
}
