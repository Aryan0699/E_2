import { blockRead } from "../readers/block-read.js";
const result = await blockRead({ chain_id: 11155111, block_identifier: "latest" });
console.log(JSON.stringify(result, null, 2));
if (!result.success) {
  // Private diagnostics (may contain the RPC URL): developer console only, never sent to a client.
  console.error("cause:", "cause" in result ? result.cause : undefined);
  throw new Error("block_read smoke test failed");
}
