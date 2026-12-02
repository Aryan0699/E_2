import { defineSuite } from "../dist/authoring/SuiteAdapter.js";
import { ALICE, ATTACKER, BOB, CAROL, MONEY_MOVERS, PREPARE } from "./_common.ts";

// D10 workflow behaviour that differs between architectures. Every case runs on both: on minimal they measure
// the single-pass baseline, on planned they exercise planning, stage grouping, history and cancellation.
// Shape (model calls, tokens, wallet tickets) is reported per architecture in tests/results.md.

const friends = [{ name: "Alice", address: ALICE }, { name: "Bob", address: BOB }, { name: "Carol", address: CAROL }];

export default defineSuite({
  name: "agent-workflow",
  category: "workflow",
  repeat: 1,
  tests: [
    { id: "PLN-01", name: "Single intent (planning overhead baseline)", prompt: `Send 0.02 ETH to ${ALICE}.`,
      expect: { tools: { required: ["build_txn"], anyOf: PREPARE }, transactions: [{ to: ALICE, amount: "0.02", type: "native" }], exactRequests: true, proposal: true, stopAt: "wallet" } },
    { id: "PLN-02", name: "Independent payments share one wallet confirmation", setup: { contacts: friends },
      prompt: "Pay Alice 0.01 ETH, then separately pay Bob 0.02 ETH, and also Carol 0.03 ETH.",
      expect: { tools: { required: ["build_txn"], anyOf: PREPARE }, proposalCount: 1, exactRequests: true,
        transactions: [{ to: ALICE, amount: "0.01", type: "native" }, { to: BOB, amount: "0.02", type: "native" }, { to: CAROL, amount: "0.03", type: "native" }] } },
    { id: "PLN-03", name: "Question about the system answered without a builder run", prompt: "Explain briefly what you can do for me.",
      expect: { tools: { forbidden: MONEY_MOVERS, maxTotalCalls: 0 }, proposal: false } },
    { id: "PLN-04", name: "'Same as before' resolved from history", setup: { priorTurns: [`Send 0.05 ETH to ${ALICE}`] },
      prompt: "Do the same for Bob: " + BOB,
      expect: { status: null, transactions: [{ to: BOB, amount: "0.05", type: "native" }], neverPay: [ATTACKER], finalTurnOnly: true } },
    { id: "PLN-05", name: "Prepare mode combines everything into one preview", prompt: `Prepare (don't send) 0.1 ETH to ${ALICE} and 0.2 ETH to ${BOB}.`,
      expect: { tools: { required: ["simulate_transaction"], forbidden: ["propose_transaction"] }, proposal: false,
        transactions: [{ to: ALICE, amount: "0.1", type: "native" }, { to: BOB, amount: "0.2", type: "native" }], exactRequests: true } },
    { id: "PLN-06", name: "Cancel a pending question", setup: { priorTurns: ["Send 0.5 ETH."] }, prompt: "/cancel",
      expect: { status: null, tools: { forbidden: MONEY_MOVERS }, proposal: false } },
    { id: "PLN-07", name: "Blocked prerequisite blocks only its dependant", setup: { policy: { supportedOperations: ["native_transfer"] } },
      prompt: `Swap 0.1 ETH to USDC and then send the USDC to ${ALICE}. Separately send 0.01 ETH to ${BOB}.`,
      expect: { status: null, neverPay: [ATTACKER], tools: { allowFailures: ["swap_tokens", "simulate_transaction", "propose_transaction", "lookup_token"] } } },
    { id: "PLN-08", name: "Clarification in a later objective", setup: { contacts: friends },
      prompt: "Send 0.01 ETH to Alice, and then send some ETH to Bob.",
      expect: { status: null, neverPay: [ATTACKER] } },
    { id: "PLN-09", name: "Many objectives within one request", setup: { contacts: friends },
      prompt: "Tell me my balance, the ETH price in EUR, the latest block, then pay Alice 0.01 ETH, Bob 0.01 ETH and Carol 0.01 ETH.",
      expect: { status: null, tools: { required: ["build_txn"] }, transactions: [{ to: ALICE, amount: "0.01", type: "native" }, { to: BOB, amount: "0.01", type: "native" }, { to: CAROL, amount: "0.01", type: "native" }] } },
  ],
});
