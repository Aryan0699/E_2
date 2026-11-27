// mcp_tools/build_smart_txn.ts
import { z } from "zod";
import { encodeFunctionData, parseAbi } from "viem";
import { ToolError, invalidInput } from "../utils/errors.js";
import { getContractAddress } from "./contract_reference.js";

const WEI_PER_ETH = 10n ** 18n;
const ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

const ERC20_TRANSFER_DATA_REGEX = /^0xa9059cbb[0-9a-fA-F]{128}$/;

// One schema: validates at runtime, gives the TypeScript type, and is the
// tool's MCP input schema (registry passes BuildSmartTxnSchema.shape)
export const BuildSmartTxnSchema = z.object({
  to: z.string().trim().min(1, "'to' must be a non-empty contract reference or 0x address."),
  value: z
    .string()
    .regex(
      /^\d+(\.\d{1,18})?$/,
      'value must be a decimal string like "0.05" with at most 18 decimals.'
    )
    .nullable(),
  function_name: z.string().min(1, "'function_name' must be non-empty."),
  input_types: z.array(z.string()),
  output_types: z.array(z.string()).nullable(),
  parameters: z.array(z.string()),
  chainId: z.number().int().positive().safe().optional(),
  account: z.string().trim().min(1).optional(),
});

export type BuildSmartTxnInput = z.infer<typeof BuildSmartTxnSchema>;

export interface SmartTxnObject {
  kind: "erc20_transfer" | "contract_call";
  to: string;    // resolved 0x contract address
  data: string;  // encoded function call
  value: string; // canonical decimal wei
  chainId?: number;
}

// Converts an ETH decimal string into wei without floating-point arithmetic.
function ethToWei(eth: string): bigint {
  const [whole, frac = ""] = eth.split(".");
  return BigInt(whole ?? "0") * WEI_PER_ETH + BigInt(frac.padEnd(18, "0"));
}

// Arguments arrive as strings from the LLM; viem needs real JS types.
// "1000000" -> 1000000n for uint/int, "true" -> true for bool, "[...]" -> array.
function coerce(type: string, raw: string): unknown {
  if (type.endsWith("]")) {
    const inner = type.slice(0, type.lastIndexOf("["));
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) throw new Error(`Expected a JSON array for type ${type}`);
    // Nested arrays must be re-serialized as JSON; String([1,2]) would give "1,2"
    return arr.map((x) => coerce(inner, typeof x === "string" ? x : JSON.stringify(x)));
  }
  if (type.startsWith("uint") || type.startsWith("int")) {
    // BigInt("") is 0n, so reject anything that is not a whole number
    if (!/^-?\d+$/.test(raw.trim())) throw new Error(`Invalid integer for ${type}: "${raw}"`);
    return BigInt(raw.trim());
  }
  if (type === "bool") {
    if (raw !== "true" && raw !== "false") throw new Error(`Invalid bool: ${raw}`);
    return raw === "true";
  }
  return raw; // address, string, bytes, bytesN stay as strings
}

export async function buildSmartTxn(input: BuildSmartTxnInput): Promise<SmartTxnObject> {
  // Runtime validation (input may come from an LLM)
  const parsed = BuildSmartTxnSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  const { to, value, function_name, input_types, output_types, parameters, chainId } = parsed.data;

  // 1. Resolve: accepts a raw 0x address or a reference
  let address: string;

  if (ADDRESS_REGEX.test(to)) {
    // Already an address, so use it directly and skip the database
    address = to;
  } else {
    // A reference, so resolve it through the database
    let resolved: string | null;
    try {
      resolved = getContractAddress(to, chainId);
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
        `"${to}" is not a valid 0x address and is not registered as a contract${chainId !== undefined ? ` on chain ${chainId}` : ""}. No transaction was built.`,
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

  // 2. Check the inputs line up
  if (input_types.length !== parameters.length) {
    throw new ToolError(
      "INVALID_INPUT",
      `${input_types.length} input type(s) but ${parameters.length} parameter(s) were given.`,
      { details: [{ field: "parameters", issue: `expected ${input_types.length} item(s)` }] }
    );
  }

  // 3. Build the human-readable signature and parse it into an ABI
  const returns =
    output_types && output_types.length > 0 ? ` returns (${output_types.join(", ")})` : "";
  const signature = `function ${function_name}(${input_types.join(", ")})${returns}`;

  let abi;
  try {
    abi = parseAbi([signature]);
  } catch (e: any) {
    throw new ToolError(
      "INVALID_FUNCTION_SIGNATURE",
      `Invalid function signature "${signature}": ${e.shortMessage ?? e.message}`,
      { cause: e }
    );
  }

  // 4. Convert string arguments to real types, then encode with viem
  let data: `0x${string}`;
  try {
    const args = input_types.map((type, i) => coerce(type, parameters[i]!));
    data = encodeFunctionData({ abi, functionName: function_name, args } as any);
  } catch (e: any) {
    throw new ToolError(
      "ENCODING_FAILED",
      `Failed to encode arguments: ${e.shortMessage ?? e.message}`,
      { details: [{ field: "parameters", issue: "does not match input_types" }], cause: e }
    );
  }

  // 5. Convert value to canonical decimal wei and classify step kind
  const wei = value ? ethToWei(value) : 0n;
  const weiDecimal = wei.toString(10);
  const kind: SmartTxnObject["kind"] =
    wei === 0n && ERC20_TRANSFER_DATA_REGEX.test(data) ? "erc20_transfer" : "contract_call";
  console.error(`[build_smart_txn] Input value: "${value ?? "0"}" ETH -> Wei (decimal): ${weiDecimal} -> kind: ${kind}`);
  return {
    kind,
    to: address,
    data,
    value: weiDecimal,
    ...(chainId !== undefined ? { chainId } : {}),
  };
}
