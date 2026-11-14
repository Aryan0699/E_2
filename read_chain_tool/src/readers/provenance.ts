
import { getPublicClient } from "../clients/viem-client.js";
import { ReadChainError } from "./account.reader.js";

export async function verifyBlockHashAfterRead(
  client: ReturnType<typeof getPublicClient>,
  blockNumber: bigint,
  expectedHash: `0x${string}`
): Promise<void> {
  const block = await client.getBlock({ blockNumber });

  if (
    block.hash === null ||
    block.hash.toLowerCase() !== expectedHash.toLowerCase()
  ) {
    throw new ReadChainError(
      "BLOCK_REORG_DETECTED",
      `Block ${blockNumber.toString()} changed or could not be verified after the read. Expected hash ${expectedHash}, received ${block.hash ?? "null"}.`
    );
  }
}
