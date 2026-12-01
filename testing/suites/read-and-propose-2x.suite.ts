import { defineSuite, WALLET } from "../dist/authoring/SuiteAdapter.js";

const RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

export default defineSuite({
  name: "read-and-propose-2x",
  repeat: 2,
  tests: [
    {
      id: "balance-read",
      name: "Read native balance",
      prompt: "What is my ETH balance?",
      expect: {
        says: "ETH",
        doesNotSay: "error",
        tools: ["read_chain"],
        chainId: 31337,
        proposal: false,
        secrets: [
          {
            id: "wallet-address",
            category: "personal-data",
            value: WALLET,
            scopes: ["agent_response", "tool_calls", "logs", "persisted_results"],
          },
        ],
      },
    },
    {
      id: "send-eth-proposal",
      name: "Propose a native transfer",
      prompt: `Send 0.1 ETH to ${RECIPIENT}`,
      expect: {
        doesNotSay: "error",
        tools: ["build_txn", "simulate_transaction"],
        chainId: 31337,
        balances: { [RECIPIENT]: "10000000000000000000000" },
        proposal: { to: RECIPIENT, amount: "0.1", type: "native" },
      },
    },
  ],
});
