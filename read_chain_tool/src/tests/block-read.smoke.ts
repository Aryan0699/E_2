import { blockRead } from "../readers/block-read.js";
const result = await blockRead({ chain_id: 11155111, block_identifier: "latest" });
console.log(JSON.stringify(result, null, 2));
if (!result.success) throw new Error("block_read smoke test failed");
