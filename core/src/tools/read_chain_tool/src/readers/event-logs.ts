import { z } from "zod";
import { getPublicClient } from "../clients/viem-client.js";
import { AddressSchema, safeRead, success } from "./common.js";

export const EventLogsSchema = z.object({
  chain_id: z.number().int().positive(),
  contract_address: AddressSchema,
  from_block: z.number().int().nonnegative(),
  to_block: z.union([z.number().int().nonnegative(), z.literal("latest")]),
  topics: z.array(z.union([z.string().regex(/^0x[0-9a-fA-F]{64}$/), z.null(), z.array(z.string().regex(/^0x[0-9a-fA-F]{64}$/))])).optional(),
  max_logs: z.number().int().positive().max(2000).optional().default(500),
});
export type EventLogsInput = z.input<typeof EventLogsSchema>;

export async function eventLogs(raw: EventLogsInput) {
  const parsed = EventLogsSchema.safeParse(raw);
  if (!parsed.success) return { success: false, operation: "event_logs", chain_id: raw.chain_id, data: null, error: { code: "INVALID_INPUT", message: parsed.error.message } };
  const input = parsed.data;
  if (typeof input.to_block === "number" && input.to_block < input.from_block) {
    return { success: false, operation: "event_logs", chain_id: input.chain_id, data: null, error: { code: "INVALID_BLOCK_RANGE", message: "to_block must be >= from_block" } };
  }
  return safeRead("event_logs", input.chain_id, async () => {
    const client = getPublicClient(input.chain_id);
    const toBlock = input.to_block === "latest" ? await client.getBlockNumber() : BigInt(input.to_block);
    const filter: Record<string, unknown> = {
      address: input.contract_address, fromBlock: `0x${input.from_block.toString(16)}`,
      toBlock: `0x${toBlock.toString(16)}`,
    };
    if (input.topics) filter.topics = input.topics;
    const logs = await client.request({ method: "eth_getLogs", params: [filter as any] } as any) as any[];
    const bounded = logs.slice(0, input.max_logs);
    return success("event_logs", input.chain_id, {
      contract_address: input.contract_address,
      from_block: String(input.from_block), to_block: toBlock.toString(),
      logs_count: bounded.length, truncated: logs.length > bounded.length,
      history_complete: false, logs: bounded,
    });
  });
}
