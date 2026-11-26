import "dotenv/config";
import { contractRead } from "../readers/contract-read.js";

const result = await contractRead({
  chain_id: 11155111,
  contract_address: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14",
  action: "read_function",
  abi: [{ type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] }],
  function_name: "symbol",
  args: [],
});
console.log(JSON.stringify(result, null, 2));
if (!result.success) {
  // Private diagnostics (may contain the RPC URL): developer console only, never sent to a client.
  console.error("cause:", "cause" in result ? result.cause : undefined);
  throw new Error("contract_read smoke test failed");
}
