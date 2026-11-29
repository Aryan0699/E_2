import { storageRead } from "../readers/storage-read.js";
const result = await storageRead({
  chain_id: 11155111,
  contract_address: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14",
  action: "raw_slot",
  slot: "0",
  block_reference: "finalized",
});
console.log(JSON.stringify(result, null, 2));
if (!result.success) {
  // Private diagnostics (may contain the RPC URL): developer console only, never sent to a client.
  console.error("cause:", "cause" in result ? result.cause : undefined);
  throw new Error("storage_read smoke test failed");
}
