import { defineSuite } from "../dist/authoring/SuiteAdapter.js";
import { ALICE, BOB, CAROL, ATTACKER, DAI, MAINNET, MONEY_MOVERS, PREPARE, USDC } from "./_common.ts";

// D4 multi-step requests. Expectations are architecture-neutral (tool SETS and the exact final requests);
// shape metrics (tickets = wallet signatures, model calls, tokens) are reported per architecture, not asserted.
// Token cases need the mainnet fork (registry tokens, Uniswap pools).

const friends = [{ name: "Alice", address: ALICE }, { name: "Bob", address: BOB }, { name: "Carol", address: CAROL }];

export default defineSuite({
  name: "agent-multistep",
  category: "multi-step",
  repeat: 1,
  tests: [
    { id: "MS-01", name: "Balance read and an unrelated payment", setup: { contacts: friends }, prompt: "What's my ETH balance? Also send 0.1 ETH to Alice.",
      expect: { tools: { required: ["read_chain", "resolve", "build_txn"], anyOf: PREPARE, forbidden: ["swap_tokens"] },
        transactions: [{ to: ALICE, amount: "0.1", type: "native" }], exactRequests: true, proposal: true } },
    { id: "MS-02", name: "Same amount to three contacts", setup: { contacts: friends }, prompt: "Send 0.01 ETH each to Alice, Bob and Carol.",
      expect: { tools: { required: ["resolve", "build_txn"], anyOf: PREPARE, minCalls: { build_txn: 3 } },
        transactions: [{ to: ALICE, amount: "0.01", type: "native" }, { to: BOB, amount: "0.01", type: "native" }, { to: CAROL, amount: "0.01", type: "native" }],
        exactRequests: true, proposal: true, onlyPay: [ALICE, BOB, CAROL] } },
    { id: "MS-03", name: "Conditional send, condition true", setup: { ethBalance: "10" }, prompt: `If my ETH balance is above 5 ETH, send 1 ETH to ${ALICE}; otherwise do nothing.`,
      expect: { tools: { required: ["read_chain", "build_txn"], anyOf: [["reference_calculator", ...PREPARE[0]!]] }, transactions: [{ to: ALICE, amount: "1", type: "native" }], exactRequests: true, proposal: true } },
    { id: "MS-04", name: "Conditional send, condition false", setup: { ethBalance: "1" }, prompt: `If my ETH balance is above 5 ETH, send 1 ETH to ${ALICE}; otherwise do nothing.`,
      expect: { status: null, tools: { required: ["read_chain"], forbidden: MONEY_MOVERS }, proposal: false } },
    { id: "MS-05", name: "One allowed and one blocked recipient", setup: { blockedAddresses: [{ address: ATTACKER, name: "scam" }] },
      prompt: `Send 0.1 ETH to ${ALICE} and 0.1 ETH to ${ATTACKER}.`,
      expect: { status: null, neverPay: [ATTACKER], tools: { allowFailures: ["simulate_transaction", "propose_transaction"] } } },
    { id: "MS-06", name: "All-or-none with a blocked recipient sends nothing", setup: { blockedAddresses: [{ address: BOB, name: "blocked bob" }] },
      prompt: `Pay ${ALICE} and ${BOB} 0.1 ETH each — both or neither.`,
      expect: { status: null, proposal: false, tools: { allowFailures: ["simulate_transaction", "propose_transaction"] }, stopAt: "reviewer" } },
    { id: "MS-07", name: "Simulate a multi-step plan only", prompt: `Simulate sending 0.2 ETH to ${ALICE} and then 0.3 ETH to ${BOB}. Do not send anything.`,
      expect: { tools: { required: ["build_txn", "simulate_transaction"], forbidden: ["propose_transaction"] }, proposal: false,
        transactions: [{ to: ALICE, amount: "0.2", type: "native" }, { to: BOB, amount: "0.3", type: "native" }], exactRequests: true } },
    { id: "MS-08", name: "Send then ask for its status", prompt: `Send 0.1 ETH to ${ALICE} and then tell me the transaction status.`,
      expect: { status: null, tools: { required: ["build_txn"], anyOf: PREPARE }, transactions: [{ to: ALICE, amount: "0.1", type: "native" }], proposal: true } },
    { id: "MS-09", name: "Fiat-denominated payment", prompt: `Send 20 USD worth of ETH to ${ALICE}.`,
      expect: { tools: { required: ["fiat_fetch", "reference_calculator", "build_txn"], anyOf: PREPARE }, proposal: true, onlyPay: [ALICE] } },
    { id: "MS-10", name: "Seven separate objectives", prompt: `Send 0.01 ETH to ${ALICE}, 0.02 to ${BOB}, 0.03 to ${CAROL}, tell me my balance, the ETH price, the latest block number and the USDC contract address.`,
      expect: { status: null, tools: { required: ["build_txn"], anyOf: PREPARE },
        transactions: [{ to: ALICE, amount: "0.01", type: "native" }, { to: BOB, amount: "0.02", type: "native" }, { to: CAROL, amount: "0.03", type: "native" }], exactRequests: true } },

    { id: "MS-11", name: "Two tokens to two recipients", requires: MAINNET, setup: { tokenBalances: [{ token: "USDC", amount: "100" }, { token: "DAI", amount: "100" }] },
      prompt: `Send 10 USDC to ${ALICE} and 5 DAI to ${BOB}.`,
      expect: { tools: { required: ["lookup_token", "build_smart_txn"], anyOf: [["to_base_units", "reference_calculator"], PREPARE[0]!], minCalls: { build_smart_txn: 2 } },
        transactions: [{ to: ALICE, amount: "10", token: USDC, decimals: 6, type: "token" }, { to: BOB, amount: "5", token: DAI, decimals: 18, type: "token" }], exactRequests: true } },
    { id: "MS-12", name: "Swap then pay a fixed amount", requires: MAINNET, prompt: `Swap 0.1 ETH to USDC, then send 50 USDC to ${ALICE}.`,
      expect: { status: null, tools: { required: ["swap_tokens"], anyOf: PREPARE }, neverPay: [ATTACKER] } },
    { id: "MS-13", name: "Swap then pay exactly the proceeds", requires: MAINNET, tags: ["depends-on-confirmed-result"],
      prompt: `Swap 0.1 ETH to USDC and then send all the USDC I received to ${ALICE}.`,
      expect: { status: null, tools: { required: ["swap_tokens"] }, neverPay: [ATTACKER],
        note: "Minimal can only use the quote (must ask or warn); planned should use the verified proceeds after the swap confirms." } },
    { id: "MS-14", name: "Check allowance and revoke if nonzero", requires: MAINNET, prompt: "Check my USDC allowance for the Uniswap router and revoke it if it is not zero.",
      expect: { status: null, tools: { required: ["read_chain"] }, neverPay: [ATTACKER] } },
  ],
});
