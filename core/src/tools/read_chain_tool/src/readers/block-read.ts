import { z } from "zod";
import { getPublicClient } from "../clients/viem-client.js";
import { BlockRefSchema, safeRead, success } from "./common.js";

export const BlockReadSchema = z.object({
  chain_id: z.number().int().positive(),
  block_identifier: BlockRefSchema,
  include_transactions: z.boolean().optional().default(false),
});
export type BlockReadInput = z.input<typeof BlockReadSchema>;

export async function blockRead(raw: BlockReadInput) {
  const parsed = BlockReadSchema.safeParse(raw);
  if (!parsed.success) return { success: false, operation: "block_read", chain_id: raw.chain_id, data: null, error: { code: "INVALID_INPUT", message: parsed.error.message } };
  const input = parsed.data;
  return safeRead("block_read", input.chain_id, async () => {
    const client = getPublicClient(input.chain_id);
    const block = typeof input.block_identifier === "number"
      ? await client.getBlock({ blockNumber: BigInt(input.block_identifier), includeTransactions: input.include_transactions })
      : await client.getBlock({ blockTag: input.block_identifier, includeTransactions: input.include_transactions });
    return success("block_read", input.chain_id, {
      number: block.number, hash: block.hash, parent_hash: block.parentHash,
      timestamp: block.timestamp, miner: block.miner, fee_recipient: block.miner,
      gas_limit: block.gasLimit, gas_used: block.gasUsed, base_fee_per_gas: block.baseFeePerGas,
      state_root: block.stateRoot, transactions_root: block.transactionsRoot,
      receipts_root: block.receiptsRoot, logs_bloom: block.logsBloom,
      transactions: block.transactions, transaction_count: block.transactions.length,
      withdrawals: block.withdrawals ?? null, withdrawals_root: block.withdrawalsRoot ?? null,
      blob_gas_used: block.blobGasUsed ?? null, excess_blob_gas: block.excessBlobGas ?? null,
      size_bytes: block.size ?? null, extra_data: block.extraData, nonce: block.nonce,
      difficulty: block.difficulty, mix_hash: block.mixHash,
    });
  });
}
