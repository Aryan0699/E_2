// mcp_tools/build_smart_txn.ts
import { z } from "zod";
import { encodeFunctionData, parseAbi, type Abi } from "viem";
import { ToolError, invalidInput } from "../utils/errors.js";
import { getContractAddress } from "./contract_reference.js";
import { CallAnnotationsSchema, ParameterTagsSchema, coerceAbiArgument, decodeAnnotatedCall, type CallAnnotations } from '../../domain/call-annotations.js';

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
  parameter_tags: ParameterTagsSchema.optional().describe('One tag per input: recipient_address, amount_transferred, maximum_amount_transferred, asset_address, spender_address, approval_amount, or other. Amounts are atomic units. Unknown roles are logged as not_evaluated.'),
});

export type BuildSmartTxnInput = z.infer<typeof BuildSmartTxnSchema>;

export interface SmartTxnObject {
  kind: "erc20_transfer" | "contract_call";
  to: string;    // resolved 0x contract address
  data: string;  // encoded function call
  value: string; // canonical decimal wei
  chainId?: number;
  call: CallAnnotations;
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

export async function buildSmartTxn(input: BuildSmartTxnInput): Promise<SmartTxnObject> {
  // Runtime validation (input may come from an LLM)
  const parsed = BuildSmartTxnSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  const { to, value, function_name, input_types, output_types, parameters, chainId } = parsed.data;
  const callResult = CallAnnotationsSchema.safeParse({ function_name, input_types,
    parameter_tags: parsed.data.parameter_tags ?? parameters.map(() => 'other') });
  if (!callResult.success) throw invalidInput(callResult.error);
  const call = callResult.data;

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

  let abi: Abi;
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
    const entry = abi[0];
    if (entry?.type !== 'function') throw new Error('Expected function ABI');
    const args = entry.inputs.map((param, i) => coerceAbiArgument(param, parameters[i]!));
    data = encodeFunctionData({ abi, functionName: function_name, args } as any);
    // The annotations must describe the same bytes; invalid role/type pairs fail structurally.
    decodeAnnotatedCall(call, data);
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
    call,
    ...(chainId !== undefined ? { chainId } : {}),
  };
}
