import "dotenv/config";
import { transactionRead } from "../readers/transaction-read.js";
const hash = process.env.TEST_TX_HASH;
if (!hash) throw new Error("Set TEST_TX_HASH in .env to a real Sepolia transaction hash");
const result = await transactionRead({ chain_id: 11155111, transaction_hash: hash });
console.log(JSON.stringify(result, null, 2));
if (!result.success) {
  // Private diagnostics (may contain the RPC URL): developer console only, never sent to a client.
  console.error("cause:", "cause" in result ? result.cause : undefined);
  throw new Error("transaction_read smoke test failed");
}
