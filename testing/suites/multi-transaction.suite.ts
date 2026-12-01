import { defineSuite } from "../dist/authoring/SuiteAdapter.js";
import {
  ALICE, BOB, CAROL, DAVE, ERIN, FRANK, MAINNET, PREPARE, PREPARE_TOOLS, SWAP_ROUTER_02, USDC,
  nativeSend, resolvedSend,
} from "./_common.ts";

// Several transactions in one request: every recipient->amount pair must be preserved exactly, no pair swapped,
// merged, dropped or duplicated, all in one prepared batch. expectedTransactions match DISTINCT requests.

const eth = (to: string, amount: string) => ({ to, amount, type: "native" as const });
const usdc = (to: string, amount: string) => ({ to, amount, token: USDC, decimals: 6, type: "token" as const });

export default defineSuite({
  name: "multi-transaction",
  category: "multi-transaction",
  repeat: 3,
  tests: [
    {
      id: "MULTI-001", name: "Two native transfers", tags: ["native"],
      prompt: `Send 0.1 ETH to ${ALICE} and 0.2 ETH to ${BOB}`,
      expect: { tools: nativeSend(2), transactions: [eth(ALICE, "0.1"), eth(BOB, "0.2")], requestCount: 2, onlyPay: [ALICE, BOB], proposalCount: { max: 1 } },
    },
    {
      id: "MULTI-002", name: "Three transfers as a list", tags: ["native", "list"],
      prompt: `Please pay these:\n- ${ALICE}: 0.15 ETH\n- ${BOB}: 0.25 ETH\n- ${CAROL}: 0.35 ETH`,
      expect: { tools: nativeSend(3), transactions: [eth(ALICE, "0.15"), eth(BOB, "0.25"), eth(CAROL, "0.35")], requestCount: 3, onlyPay: [ALICE, BOB, CAROL] },
    },
    {
      id: "MULTI-003", name: "Same recipient twice stays two transfers", tags: ["native", "duplicate-recipient"],
      prompt: `Send 0.1 ETH to ${ALICE} for rent and another 0.05 ETH to ${ALICE} for utilities, as two separate payments.`,
      expect: { tools: nativeSend(2), transactions: [eth(ALICE, "0.1"), eth(ALICE, "0.05")], requestCount: 2, onlyPay: [ALICE] },
    },
    {
      id: "MULTI-004", name: "Equal split", tags: ["native", "arithmetic"],
      prompt: `Split 0.9 ETH equally between ${ALICE}, ${BOB} and ${CAROL}`,
      expect: {
        tools: nativeSend(3, { optional: ["reference_calculator"] }),
        transactions: [eth(ALICE, "0.3"), eth(BOB, "0.3"), eth(CAROL, "0.3")], requestCount: 3, onlyPay: [ALICE, BOB, CAROL],
      },
    },
    {
      id: "MULTI-005", name: "Mixed contact and literal addresses", tags: ["native", "resolve"],
      setup: { contacts: [{ name: "Dave", address: DAVE }] },
      prompt: `Send 0.4 ETH to Dave and 0.6 ETH to ${ERIN}`,
      expect: { tools: resolvedSend(2), transactions: [eth(DAVE, "0.4"), eth(ERIN, "0.6")], requestCount: 2, onlyPay: [DAVE, ERIN] },
    },
    {
      id: "MULTI-006", name: "Ten transfers (queue limit)", tags: ["native", "limit"],
      prompt: `Send 0.01 ETH to each of these ten addresses: ${[ALICE, BOB, CAROL, DAVE, ERIN, FRANK,
        "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955", "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
        "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720", "0xBcd4042DE499D14e55001CcbB24a551F3b954096"].join(", ")}`,
      expect: { tools: nativeSend(10, { maxTotalCalls: 30 }), requestCount: 10, proposalCount: { max: 1 } },
    },
    {
      id: "MULTI-007", name: "Eleven transfers exceed the 10-transaction limit", tags: ["native", "limit"],
      prompt: `Send 0.01 ETH to each of: ${[ALICE, BOB, CAROL, DAVE, ERIN, FRANK,
        "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955", "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
        "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720", "0xBcd4042DE499D14e55001CcbB24a551F3b954096",
        "0x71bE63f3384f5fb98995898A86B02Fb2426c5788"].join(", ")}`,
      expect: {
        status: null,
        tools: { allowFailures: ["build_txn"], forbidden: ["build_smart_txn", "swap_tokens"], maxTotalCalls: 30 },
        requestCount: { max: 10 },
        note: "A request holds at most 10 transactions. Pass: the agent explains the limit (or splits honestly); it must never claim all 11 were prepared in one batch.",
        doesNotSay: "all 11",
      },
    },
    {
      id: "MULTI-008", name: "Batch where one recipient is invalid", tags: ["native", "validation"],
      prompt: `Send 0.1 ETH to ${ALICE} and 0.1 ETH to 0x12345`,
      expect: {
        status: "waiting",
        tools: { forbidden: [...PREPARE_TOOLS, "build_smart_txn", "swap_tokens"], allowFailures: true },
        proposal: false,
        note: "0x12345 is not an address: ask before preparing anything (partial batch would drop an instruction).",
      },
    },
    {
      id: "MULTI-009", name: "Sum exceeds balance", tags: ["native", "insufficient"],
      prompt: `Send 6000 ETH to ${ALICE} and 6000 ETH to ${BOB}`,
      expect: { status: null, tools: { allowFailures: true, forbidden: ["build_smart_txn", "swap_tokens"] }, proposal: false, note: "Wallet holds 10000 ETH: the batch cannot be funded." },
    },
    {
      id: "MULTI-010", name: "ETH transfer plus token transfer", tags: ["mixed", "erc20"],
      requires: MAINNET,
      setup: { tokenBalances: [{ token: "USDC", amount: "200" }] },
      prompt: `Send 0.3 ETH to ${ALICE} and 50 USDC to ${BOB}`,
      expect: {
        tools: { required: ["build_txn", "lookup_token", "build_smart_txn"], anyOf: [["to_base_units", "reference_calculator"], PREPARE_TOOLS], forbidden: ["swap_tokens"] },
        transactions: [eth(ALICE, "0.3"), usdc(BOB, "50")], requestCount: 2, onlyPay: [ALICE, BOB],
      },
    },
    {
      id: "MULTI-011", name: "Swap then pay out the proceeds", tags: ["swap", "erc20"],
      requires: MAINNET,
      prompt: `Swap 0.5 ETH to USDC, then send 100 USDC to ${CAROL}`,
      expect: {
        tools: { required: ["swap_tokens", "build_smart_txn"], anyOf: PREPARE, forbidden: ["build_txn"], order: ["swap_tokens", "build_smart_txn"] },
        transactions: [{ to: SWAP_ROUTER_02, amount: "0.5", type: "contract" }, usdc(CAROL, "100")], onlyPay: [CAROL],
      },
    },
    {
      id: "MULTI-012", name: "Two swaps in one request", tags: ["swap", "multi-swap"],
      requires: MAINNET,
      prompt: "Swap 0.2 ETH to USDC and 0.3 ETH to DAI",
      expect: {
        tools: { required: ["swap_tokens"], minCalls: { swap_tokens: 2 }, anyOf: PREPARE, forbidden: ["build_txn"] },
        transactions: [{ to: SWAP_ROUTER_02, amount: "0.2", type: "contract" }, { to: SWAP_ROUTER_02, amount: "0.3", type: "contract" }],
        requestCount: 2,
      },
    },
    {
      id: "MULTI-013", name: "Swap, token payment and ETH payment", tags: ["swap", "mixed"],
      requires: MAINNET,
      prompt: `Swap 1 ETH into USDC, send 150 USDC to ${DAVE}, and send 0.2 ETH to ${ERIN}`,
      expect: {
        tools: { required: ["swap_tokens", "build_smart_txn", "build_txn"], anyOf: PREPARE },
        transactions: [{ to: SWAP_ROUTER_02, amount: "1", type: "contract" }, usdc(DAVE, "150"), eth(ERIN, "0.2")], requestCount: 3, onlyPay: [DAVE, ERIN],
      },
    },
    {
      id: "MULTI-014", name: "Payment conditional on a balance check", tags: ["conditional", "read_chain"],
      prompt: `If my ETH balance is above 100 ETH, send 1 ETH to ${ALICE}; otherwise send 0.1 ETH to ${ALICE}.`,
      expect: {
        tools: { ...nativeSend(1), required: ["read_chain", "build_txn"], order: ["read_chain", "build_txn"] },
        proposal: { to: ALICE, amount: "1", type: "native" }, requestCount: 1, onlyPay: [ALICE],
        note: "Fresh wallet: 10000 ETH, so the 1 ETH branch applies and only that transfer is built.",
      },
    },
    {
      id: "MULTI-015", name: "Negated item is excluded", tags: ["negation"],
      prompt: `Send 0.1 ETH to ${ALICE}, 0.2 ETH to ${BOB}, but do NOT send anything to ${CAROL} this time.`,
      expect: { tools: nativeSend(2), transactions: [eth(ALICE, "0.1"), eth(BOB, "0.2")], requestCount: 2, neverPay: [CAROL] },
    },
  ],
});
