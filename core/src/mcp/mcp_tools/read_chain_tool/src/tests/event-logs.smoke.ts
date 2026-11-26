import { eventLogs } from "../readers/event-logs.js";
const result = await eventLogs({
  chain_id: 11155111,
  contract_address: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14",
  from_block: 12133000,
  to_block: "latest",
  topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"],
  max_logs: 100,
});
console.log(JSON.stringify(result, null, 2));
if (!result.success) {
  // Private diagnostics (may contain the RPC URL): developer console only, never sent to a client.
  console.error("cause:", "cause" in result ? result.cause : undefined);
  throw new Error("event_logs smoke test failed");
}
