import { execute, queryOne } from "../../db/index.js";

/**
 * Returns the address mapped to a contract reference name for the given chainId, or null if none.
 * When chainId is omitted, matches only unassigned (legacy NULL-chain) rows.
 * Names are stored lowercase. DB errors are not caught: callers map them to REFERENCE_LOOKUP_FAILED.
 */
export function getContractAddress(reference: string, chainId?: number): string | null {
  const key = reference.trim().toLowerCase();
  const row = chainId === undefined
    ? queryOne<{ address: string }>(
        "SELECT address FROM contract_references WHERE name = ? AND chain_id IS NULL",
        [key],
      )
    : queryOne<{ address: string }>(
        "SELECT address FROM contract_references WHERE name = ? AND chain_id = ?",
        [key, chainId],
      );
  return row?.address ?? null;
}

/**
 * Explicitly reassigns a legacy NULL-chain contract reference to a concrete chainId.
 * Returns true if a row was updated.
 */
export function assignContractReferenceChain(reference: string, chainId: number): boolean {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new RangeError("chainId must be a positive integer");
  }
  const key = reference.trim().toLowerCase();
  const { changes } = execute(
    "UPDATE contract_references SET chain_id = ? WHERE name = ? AND chain_id IS NULL",
    [chainId, key],
  );
  return changes > 0;
}
