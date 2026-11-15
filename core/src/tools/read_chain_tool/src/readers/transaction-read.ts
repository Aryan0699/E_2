import { z } from "zod";
import { getPublicClient } from "../clients/viem-client.js";
import { HashSchema, safeRead, success } from "./common.js";

export const TransactionReadSchema = z.object({
  chain_id: z.number().int().positive(),
  transaction_hash: HashSchema,
  include: z.array(z.enum(["transaction", "receipt", "confirmations"])).optional()
    .default(["transaction", "receipt", "confirmations"]),
});
export type TransactionReadInput = z.input<typeof TransactionReadSchema>;

export async function transactionRead(raw: TransactionReadInput) {
  const parsed = TransactionReadSchema.safeParse(raw);
  if (!parsed.success) return { success: false, operation: "transaction_read", chain_id: raw.chain_id, data: null, error: { code: "INVALID_INPUT", message: parsed.error.message } };
  const input = parsed.data;
  return safeRead("transaction_read", input.chain_id, async () => {
    const client = getPublicClient(input.chain_id);
    const [txResult, receiptResult] = await Promise.allSettled([
      client.getTransaction({ hash: input.transaction_hash as `0x${string}` }),
      client.getTransactionReceipt({ hash: input.transaction_hash as `0x${string}` }),
    ]);
    const tx = txResult.status === "fulfilled" ? txResult.value : null;
    const receipt = receiptResult.status === "fulfilled" ? receiptResult.value : null;
    if (!tx && !receipt) throw new Error("Transaction not found by the configured RPC provider");
    const data: Record<string, unknown> = {};
    if (input.include.includes("transaction")) data.transaction = tx;
    if (input.include.includes("receipt")) data.receipt = receipt;
    if (input.include.includes("confirmations")) {
      if (receipt?.blockNumber !== undefined) {
        const head = await client.getBlockNumber();
        data.block_context = {
          block_number: receipt.blockNumber.toString(),
          block_hash: receipt.blockHash,
          transaction_index: receipt.transactionIndex,
          confirmations: (head - receipt.blockNumber + 1n).toString(),
          head_block_number: head.toString(),
        };
      } else data.block_context = null;
    }
    return success("transaction_read", input.chain_id, {
      state: receipt ? receipt.status : tx?.blockNumber ? "mined_receipt_unavailable" : "pending_or_unconfirmed",
      ...data,
    });
  });
}
