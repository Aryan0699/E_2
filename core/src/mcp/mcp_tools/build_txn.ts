// mcp_tools/build_txn.ts
import { z } from "zod";
import type { ToolContext } from "../define_tool.js";
import { currentCallHost } from "../host_context.js";
import { hasDraftScope, type TransactionDraftStore } from "../transaction-drafts.js";
import { ToolError, invalidInput, throwIfAborted } from "../utils/errors.js";
import { getContractAddress } from "../../tools/contract_reference.js";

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

let draftStore: TransactionDraftStore | undefined;

export function configureBuildTxnDrafts(store: TransactionDraftStore): void {
  draftStore = store;
}

// Converts an ETH decimal string into wei without floating-point arithmetic.
function ethToWei(eth: string): bigint {
  const [whole, frac = ""] = eth.split(".");
  return BigInt(whole ?? "0") * WEI_PER_ETH + BigInt(frac.padEnd(18, "0"));
}

// Returns the address, or null if the reference is not mapped. Throws if the DB fails.
async function resolveReference(reference: string): Promise<string | null> {
  return getContractAddress(reference);
}

export async function buildTxn(input: BuildTxnInput, { signal }: ToolContext = {}): Promise<TxnObject | { draftId: string }> {
  console.error("[mcp] build_txn called"); // stdout carries MCP messages.
  // Runtime validation (input may come from an LLM, so don't trust the TS type alone)
  const parsed = BuildTxnSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  const { to, value } = parsed.data;
  const host = currentCallHost();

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

  if (host?.turnId) {
    if (!hasDraftScope(host) || !draftStore) {
      throw new ToolError("INTERNAL_ERROR", "A signed-in wallet and chain are required to create a draft.");
    }
    throwIfAborted(signal);
    const draftId = draftStore.create(host, { kind: "native_transfer", to: address, value: wei.toString(), data: "0x" });
    return { draftId };
  }

  return { to: address, value: "0x" + wei.toString(16) };
}
