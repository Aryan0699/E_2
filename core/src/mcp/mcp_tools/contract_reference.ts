import { queryOne } from "../../db/index.js";

// Returns the address mapped to a contract reference name, or null if none.
// Names are stored lowercase. DB errors are not caught: callers map them to
// REFERENCE_LOOKUP_FAILED.
export function getContractAddress(reference: string): string | null {
  const key = reference.trim().toLowerCase();
  const row = queryOne<{ address: string }>(
    "SELECT address FROM contract_references WHERE name = ?",
    [key]
  );
  return row?.address ?? null;
}
