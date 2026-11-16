import { z } from "zod";
import { extractContractAbi } from "../../tools/get_abi_fetch_standalone.js";
import type { ToolContext } from "../define_tool.js";

export const GetAbiSchema = z.object({
  contract_address: z
    .string()
    .trim()
    .describe("The contract's 0x address (42 hex characters)."),
  tag: z
    .union([z.literal(0), z.literal(1)])
    .describe("1 = read-only functions (view/pure), 0 = write functions (state-changing)."),
  chain_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("EVM chain ID, e.g. 1 Ethereum, 8453 Base, 42161 Arbitrum. Defaults to 1."),
});

export async function getAbi(args: z.infer<typeof GetAbiSchema>, ctx: ToolContext = {}) {
  return extractContractAbi(args.contract_address, args.tag, {
    ...(args.chain_id === undefined ? {} : { chainId: args.chain_id }),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
}
