// mcp_tools/build_txn.ts
import { z } from "zod";
import { ToolError, invalidInput } from "../utils/errors.js";

const WEI_PER_ETH = 10n ** 18n;
const ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

// One schema: validates at runtime, gives the TypeScript type, and is the
// tool's MCP input schema (registry passes BuildTxnSchema.shape)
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
  void key;
  return null;
}

export async function buildTxn(input: BuildTxnInput): Promise<TxnObject> {
  // Runtime validation (input may come from an LLM, so don't trust the TS type alone)
  const parsed = BuildTxnSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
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
    } catch (e) {
      throw new ToolError(
        "REFERENCE_LOOKUP_FAILED",
        `Could not look up "${to}" because the database query failed. No transaction was built.`,
        { details: [{ field: "to", issue: "lookup failed" }], cause: e }
      );
    }

    if (!resolved) {
      throw new ToolError(
        "REFERENCE_NOT_FOUND",
        `"${to}" is not a valid 0x address and is not registered as a recipient. No transaction was built.`,
        { details: [{ field: "to", issue: "not registered" }] }
      );
    }
    if (!ADDRESS_REGEX.test(resolved)) {
      throw new ToolError(
        "REFERENCE_DATA_INVALID",
        `"${to}" is mapped to a value that is not a valid Ethereum address. No transaction was built.`,
        { details: [{ field: "to", issue: "mapped address is invalid" }] }
      );
    }
    address = resolved;
  }

  const wei = ethToWei(value);
  if (wei === 0n) {
    throw new ToolError("INVALID_INPUT", "value must be greater than 0.", {
      details: [{ field: "value", issue: "must be greater than 0" }],
    });
  }

  return { to: address, value: "0x" + wei.toString(16) };
}
