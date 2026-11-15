// build-txn.ts
import { z } from "zod";

const WEI_PER_ETH = 10n ** 18n;
const ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

// One schema: validates at runtime and gives the TypeScript type
export const BuildTxnSchema = z.object({
  to: z.string().trim().min(1, "'to' must be a non-empty recipient reference or 0x address."),
  value: z
    .string()
    .regex(
      /^\d+(\.\d{1,18})?$/,
      'value must be a decimal string like "0.05" with at most 18 decimals.'
    ),
});

export type BuildTxnInput = z.infer<typeof BuildTxnSchema>;

export interface TxnObject {
  to: string;    // resolved 0x address
  value: string; // hex wei
}

// Thrown for any expected failure; the message is safe to show to the model.
export class BuildTxnError extends Error {}

// Converts an ETH decimal string into wei without floating-point arithmetic.
function ethToWei(eth: string): bigint {
  const [whole, frac = ""] = eth.split(".");
  return BigInt(whole ?? "0") * WEI_PER_ETH + BigInt(frac.padEnd(18, "0"));
}

// Returns the address, or null if the reference is not mapped. Throws if the DB fails.
// Replace the body with your real query.
async function resolveReference(reference: string): Promise<string | null> {
  const key = reference.trim().toLowerCase();
  // const { rows } = await pool.query(
  //   "SELECT address FROM contract_references WHERE name = $1 LIMIT 1",
  //   [key]
  // );
  // return rows[0]?.address ?? null;
  return null;
}

export async function buildTxn(input: BuildTxnInput): Promise<string> {
  // Runtime validation (input may come from an LLM, so don't trust the TS type alone)
  const parsed = BuildTxnSchema.safeParse(input);
  if (!parsed.success) {
    throw new BuildTxnError(
      `Error: ${parsed.error.issues.map((i) => i.message).join("; ")}`
    );
  }
  const { to, value } = parsed.data;

  // Resolve: accepts a raw 0x address or a reference
  let address: string;

  if (ADDRESS_REGEX.test(to)) {
    // Already an address, so use it directly and skip the database
    address = to;
  } else {
    // A reference, so resolve it through the database
    let resolved: string | null;
    try {
      resolved = await resolveReference(to);
    } catch (e: any) {
      throw new BuildTxnError(
        `Error: could not look up reference "${to}" because the database query failed (${e.message}). This is a system problem, not a problem with the reference. Do not retry with a different name.`
      );
    }

    if (!resolved) {
      throw new BuildTxnError(
        `Error: "${to}" is neither a valid 0x address nor a reference mapped in our database. ` +
        `No transaction was built. Tell the user this recipient is not registered, ` +
        `and ask them to check the spelling or provide a full 0x address. ` +
        `Do not guess or supply an address yourself.`
      );
    }
    if (!ADDRESS_REGEX.test(resolved)) {
      throw new BuildTxnError(
        `Error: the reference "${to}" is mapped to "${resolved}", which is not a valid Ethereum address. This is a data problem in our database; no transaction was built.`
      );
    }
    address = resolved;
  }

  const wei = ethToWei(value);
  if (wei === 0n) {
    throw new BuildTxnError("Error: value must be greater than 0.");
  }

  const txn: TxnObject = { to: address, value: "0x" + wei.toString(16) };
  return JSON.stringify(txn, null, 2);
}
