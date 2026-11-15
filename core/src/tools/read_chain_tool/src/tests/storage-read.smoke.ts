import { storageRead } from "../readers/storage-read.js";
const result = await storageRead({
  chain_id: 11155111,
  contract_address: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14",
  action: "raw_slot",
  slot: "0",
});
console.log(JSON.stringify(result, null, 2));
if (!result.success) throw new Error("storage_read smoke test failed");
