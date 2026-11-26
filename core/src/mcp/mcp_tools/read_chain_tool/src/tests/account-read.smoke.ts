import { accountRead } from "../readers/account-read.js";
const result = await accountRead({ chain_id: 11155111, address: "0x0000000000000000000000000000000000000001" });
console.log(JSON.stringify(result, null, 2));
if (!result.success) {
  // Private diagnostics (may contain the RPC URL): developer console only, never sent to a client.
  console.error("cause:", "cause" in result ? result.cause : undefined);
  throw new Error("account_read smoke test failed");
}
