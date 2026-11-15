import { z } from "zod";
import { getPublicClient } from "../clients/viem-client.js";
import { AddressSchema, BlockRefSchema, resolveBlock, safeRead, success } from "./common.js";

export const ContractReadSchema = z.object({
  chain_id: z.number().int().positive(),
  contract_address: AddressSchema,
  action: z.enum(["read_function", "get_bytecode"]),
  abi: z.array(z.record(z.string(), z.unknown())).optional(),
  function_name: z.string().min(1).optional(),
  args: z.array(z.unknown()).optional().default([]),
  block_reference: BlockRefSchema.optional(),
}).superRefine((v, ctx) => {
  if (v.action !== "read_function") return;

  if (!v.abi?.length) {
    ctx.addIssue({
      code: "custom",
      message: "read_function requires a non-empty ABI",
      path: ["abi"],
    });
    return;
  }

  if (!v.function_name) {
    ctx.addIssue({
      code: "custom",
      message: "read_function requires function_name",
      path: ["function_name"],
    });
    return;
  }

  // Find functions with the requested name and argument count.
  const matchingFunctions = v.abi.filter(
    (item) =>
      item.type === "function" &&
      item.name === v.function_name &&
      Array.isArray(item.inputs) &&
      item.inputs.length === (v.args?.length ?? 0)
  );

  if (matchingFunctions.length === 0) {
    ctx.addIssue({
      code: "custom",
      message: `No matching function '${v.function_name}' found in ABI for the supplied argument count`,
      path: ["function_name"],
    });
    return;
  }

  // Be conservative with overloaded functions.
  if (matchingFunctions.length > 1) {
    ctx.addIssue({
      code: "custom",
      message: `Function '${v.function_name}' is overloaded. Specify an unambiguous function signature.`,
      path: ["function_name"],
    });
    return;
  }

  const mutability = matchingFunctions[0].stateMutability;

  if (mutability !== "view" && mutability !== "pure") {
    ctx.addIssue({
      code: "custom",
      message: `Function '${v.function_name}' must be declared view or pure. Found: ${String(mutability)}`,
      path: ["function_name"],
    });
  }
});

export type ContractReadInput = z.input<typeof ContractReadSchema>;

export async function contractRead(raw: ContractReadInput) {

  const parsed = ContractReadSchema.safeParse(raw);

  if (!parsed.success) return { success: false, operation: "contract_read", chain_id: raw.chain_id, data: null, error: { code: "INVALID_INPUT", message: parsed.error.message } };
  const input = parsed.data;
  return safeRead("contract_read", input.chain_id, async () => {
    const client = getPublicClient(input.chain_id);
    const ctx = await resolveBlock(client, input.block_reference);
    const blockArgs = ctx.blockTag === "pending" ? { blockTag: "pending" as const } :
      ctx.blockNumber !== null ? { blockNumber: ctx.blockNumber } : {};
    if (input.action === "get_bytecode") {
      const bytecode = await client.getCode({ address: input.contract_address as `0x${string}`, ...blockArgs });
      return success("contract_read", input.chain_id, {
        action: "get_bytecode", contract_address: input.contract_address,
        bytecode: bytecode ?? "0x", has_code: !!bytecode && bytecode !== "0x",
        code_size_bytes: bytecode && bytecode !== "0x" ? (bytecode.length - 2) / 2 : 0,
      }, { block_number: ctx.blockNumber, block_hash: ctx.blockHash, state_pinned: ctx.blockNumber !== null });
    }

    const abi = input.abi as any;
    const result = await client.readContract({
      address: input.contract_address as `0x${string}`,
      abi,
      functionName: input.function_name as any,
      args: input.args as any,
      ...blockArgs,
    } as any);

    return success("contract_read", input.chain_id, {
      action: "read_function", contract_address: input.contract_address,
      function_name: input.function_name, args: input.args, result,
    }, { block_number: ctx.blockNumber, block_hash: ctx.blockHash, state_pinned: ctx.blockNumber !== null });
  });
}
