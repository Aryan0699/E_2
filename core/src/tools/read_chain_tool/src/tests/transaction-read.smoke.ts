import "dotenv/config";
import { transactionRead } from "../readers/transaction-read.js";
const hash = process.env.TEST_TX_HASH;
if (!hash) throw new Error("Set TEST_TX_HASH in .env to a real Sepolia transaction hash");
const result = await transactionRead({ chain_id: 11155111, transaction_hash: hash });
console.log(JSON.stringify(result, null, 2));
if (!result.success) throw new Error("transaction_read smoke test failed");
