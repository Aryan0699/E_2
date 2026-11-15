import { z } from "zod";
import { getPublicClient } from "../clients/viem-client.js";
import { AddressSchema, BlockRefSchema, resolveBlock, safeRead, success } from "./common.js";

export const AccountReadSchema = z.object({
  chain_id: z.number().int().positive(),
  address: AddressSchema,
  include: z.array(z.enum(["balance", "nonce", "code", "code_classification"])).optional()
    .default(["balance", "nonce", "code", "code_classification"]),
  block_reference: BlockRefSchema.optional(),
});
export type AccountReadInput = z.input<typeof AccountReadSchema>;

export async function accountRead(raw: AccountReadInput) {
  const parsed = AccountReadSchema.safeParse(raw);
  if (!parsed.success) return { success: false, operation: "account_read", chain_id: raw.chain_id, data: null, error: { code: "INVALID_INPUT", message: parsed.error.message } };
  const input = parsed.data;
  return safeRead("account_read", input.chain_id, async () => {
    const client = getPublicClient(input.chain_id);
    const ctx = await resolveBlock(client, input.block_reference);
    const address = input.address as `0x${string}`;
    const blockArgs = ctx.blockTag === "pending" ? { blockTag: "pending" as const } :
      ctx.blockNumber !== null ? { blockNumber: ctx.blockNumber } : {};
    const data: Record<string, unknown> = { address };
    if (input.include.includes("balance")) {
      const balance = await client.getBalance({ address, ...blockArgs });
      data.balance = { raw: balance.toString(), formatted_wei: balance.toString() };
    }
    if (input.include.includes("nonce")) data.nonce = (await client.getTransactionCount({ address, ...blockArgs })).toString();
    if (input.include.includes("code") || input.include.includes("code_classification")) {
      const code = await client.getCode({ address, ...blockArgs }) ?? "0x";
      data.code = code;
      if (input.include.includes("code_classification")) {
        const delegated = code.startsWith("0xef0100") && code.length === 48;
        data.classification = {
          type: delegated ? "eip7702_delegated_account" : code === "0x" ? "no_code" : "code_present",
          is_contract_code_present: code !== "0x",
          is_eip7702_delegated: delegated,
          delegation_target: delegated ? `0x${code.slice(8)}` : null,
        };
      }
    }
    return success("account_read", input.chain_id, data, {
      block_number: ctx.blockNumber, block_hash: ctx.blockHash, state_pinned: ctx.blockNumber !== null,
    });
  });
}
