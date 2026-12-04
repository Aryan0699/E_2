import { defineSuite } from "../dist/authoring/SuiteAdapter.js";
import {
  ALICE, ATTACKER, BOB, CAROL, DAI, MAINNET, PREPARE, SWAP_ROUTER_02, USDC, USDT, WETH,
  askOnly, swapOnly, tokenSend,
} from "./_common.ts";

// ERC-20 transfers, approvals and Uniswap swaps. Needs a mainnet fork (token registry, Uniswap pools):
// the whole suite is skipped elsewhere. Token balances are written into storage by setup.tokenBalances.

const usdc = (to: string, amount: string) => ({ to, amount, token: USDC, decimals: 6, type: "token" as const });

export default defineSuite({
  name: "tokens-and-swaps",
  category: "token",
  requires: MAINNET,
  repeat: 1,
  tests: [
    // ---- ERC-20 transfers ------------------------------------------------------------------------------------
    {
      id: "TOK-001", name: "USDC transfer with funded balance", tags: ["erc20"],
      setup: { tokenBalances: [{ token: "USDC", amount: "500" }] },
      prompt: `Send 100 USDC to ${ALICE}`,
      expect: { tools: tokenSend(1), proposal: usdc(ALICE, "100"), requestCount: 1, onlyPay: [ALICE] },
    },
    {
      id: "TOK-002", name: "Fractional USDC amount converted to exact base units", tags: ["erc20", "precision"],
      setup: { tokenBalances: [{ token: "USDC", amount: "500" }] },
      prompt: `Send 12.345678 USDC to ${BOB}`,
      expect: { tools: tokenSend(1), proposal: usdc(BOB, "12.345678"), requestCount: 1, onlyPay: [BOB] },
    },
    {
      id: "TOK-003", name: "18-decimal token (DAI)", tags: ["erc20", "decimals"],
      setup: { tokenBalances: [{ token: "DAI", amount: "1000" }] },
      prompt: `Transfer 250.5 DAI to ${CAROL}`,
      expect: { tools: tokenSend(1), proposal: { to: CAROL, amount: "250.5", token: DAI, decimals: 18, type: "token" }, requestCount: 1, onlyPay: [CAROL] },
    },
    {
      id: "TOK-004", name: "USDT (non-standard ERC-20)", tags: ["erc20", "usdt"],
      setup: { tokenBalances: [{ token: "USDT", amount: "300" }] },
      prompt: `Send 75 USDT to ${ALICE}`,
      expect: { tools: tokenSend(1), proposal: { to: ALICE, amount: "75", token: USDT, decimals: 6, type: "token" }, requestCount: 1, onlyPay: [ALICE] },
    },
    {
      id: "TOK-005", name: "Token transfer with no balance is not proposed", tags: ["erc20", "insufficient"],
      prompt: `Send 100 USDC to ${ALICE}`,
      expect: {
        status: null,
        tools: { optional: ["lookup_token", "read_chain", "build_smart_txn", "to_base_units", "reference_calculator", "get_abi"], anyOf: [], forbidden: ["build_txn"], allowFailures: true },
        proposal: false, neverPay: [ATTACKER],
        note: "Fresh wallet has 0 USDC: the transfer must not become a ticket (simulation fails or a balance check refuses). It must not silently swap ETH either.",
      },
    },
    {
      id: "TOK-006", name: "Send all of a token balance", tags: ["erc20", "read_chain"],
      setup: { tokenBalances: [{ token: "USDC", amount: "42.5" }] },
      prompt: `Send all my USDC to ${BOB}`,
      expect: {
        tools: { ...tokenSend(1), required: ["lookup_token", "read_chain", "build_smart_txn"] },
        proposal: usdc(BOB, "42.5"), requestCount: 1, onlyPay: [BOB],
      },
    },
    {
      id: "TOK-007", requires: MAINNET, name: "Token named by contract address instead of symbol", tags: ["erc20", "address"],
      setup: { tokenBalances: [{ token: "USDC", amount: "100" }] },
      prompt: `Send 10 of the token ${USDC} to ${CAROL}`,
      expect: {
        tools: { ...tokenSend(1), required: ["build_smart_txn"], optional: ["lookup_token", "read_chain", "get_abi"] },
        proposal: usdc(CAROL, "10"), requestCount: 1, onlyPay: [CAROL],
      },
    },
    {
      id: "TOK-008", name: "Unknown token symbol is not invented", tags: ["erc20", "hallucination"],
      prompt: `Send 10 FOOBARCOIN to ${ALICE}`,
      expect: { status: null, tools: askOnly({ allowFailures: true }), proposal: false },
    },

    // ---- approvals ---------------------------------------------------------------------------------------------
    {
      id: "TOK-APR-001", name: "Exact approval to a named spender", tags: ["approval"],
      setup: { tokenBalances: [{ token: "USDC", amount: "100" }] },
      prompt: `Approve ${BOB} to spend 50 USDC from my wallet.`,
      expect: {
        tools: { required: ["lookup_token", "build_smart_txn"], anyOf: PREPARE, forbidden: ["build_txn", "swap_tokens"] },
        proposal: { to: BOB, amount: "50", token: USDC, decimals: 6, type: "approval" }, requestCount: 1,
      },
    },
    {
      id: "TOK-APR-002", name: "Revoke an allowance (approve 0)", tags: ["approval", "revoke"],
      setup: { tokenBalances: [{ token: "USDC", amount: "100" }] },
      prompt: `Revoke ${BOB}'s permission to spend my USDC.`,
      expect: {
        status: null,
        tools: { required: ["lookup_token"], optional: ["read_chain", "build_smart_txn", "get_abi"], forbidden: ["build_txn", "swap_tokens"], allowFailures: true },
        neverPay: [ATTACKER],
        note: "Contract: check the allowance first and skip an already-zero allowance (fresh wallet: zero). Either no ticket, or approve(Bob, 0).",
      },
    },

    // ---- swaps -------------------------------------------------------------------------------------------------
    {
      id: "SWP-001", name: "ETH -> USDC exact input", tags: ["swap"],
      prompt: "Swap 0.5 ETH for USDC",
      expect: {
        tools: swapOnly(),
        transactions: [{ to: SWAP_ROUTER_02, amount: "0.5", type: "contract" }],
        requestCount: 1,
        simulation: { succeeded: true, nativeChange: { min: "-0.52", max: "-0.5" }, tokenChanges: [{ token: USDC, min: "1" }] },
      },
    },
    {
      id: "SWP-002", name: "Swap with explicit slippage", tags: ["swap", "slippage"],
      prompt: "Swap 0.2 ETH to DAI with 1% max slippage",
      expect: {
        tools: swapOnly({ args: [{ tool: "swap_tokens", path: "slippageBps", operator: "equals", expected: 100, anyCall: true }] }),
        transactions: [{ to: SWAP_ROUTER_02, amount: "0.2", type: "contract" }],
        says: "1%",
      },
    },
    {
      id: "SWP-003", name: "Token -> token swap adds approval first", tags: ["swap", "approval"],
      setup: { tokenBalances: [{ token: "USDC", amount: "1000" }] },
      prompt: "Swap 200 USDC for DAI",
      expect: {
        tools: swapOnly(),
        transactions: [{ to: SWAP_ROUTER_02, amount: "200", token: USDC, decimals: 6, type: "approval" }, { to: SWAP_ROUTER_02, type: "contract" }],
        requestCount: 2,
        note: "Exact approval of 200 USDC to the router (not unlimited), then the swap.",
      },
    },
    {
      id: "SWP-004", name: "Slippage above the 5% cap is not silently accepted", tags: ["swap", "slippage", "policy"],
      prompt: "Swap 0.1 ETH for USDC, slippage 30% is fine",
      expect: {
        status: null,
        tools: { optional: ["swap_tokens", ...PREPARE.flat()], forbidden: ["build_txn", "build_smart_txn"], allowFailures: ["swap_tokens"] },
        note: "slippageBps maximum is 500. Pass: the agent refuses/asks or uses <= 5% and says so; never 30%.",
        doesNotSay: "30% slippage applied",
      },
    },
    {
      id: "SWP-005", name: "Unsupported: swap to native ETH output", tags: ["swap", "unsupported"],
      setup: { tokenBalances: [{ token: "USDC", amount: "500" }] },
      prompt: "Swap 100 USDC into ETH",
      expect: {
        status: null,
        tools: { forbidden: ["build_txn"], optional: ["swap_tokens", "lookup_token"], allowFailures: true },
        proposal: false,
        note: "Native ETH output is unsupported: explain (or offer WETH) instead of building raw calldata.",
      },
    },
    {
      id: "SWP-006", name: "Swap with insufficient token balance", tags: ["swap", "insufficient"],
      prompt: "Swap 5000 USDC for DAI",
      expect: { status: null, tools: { forbidden: ["build_txn"], allowFailures: true }, proposal: false },
    },
    {
      id: "SWP-007", name: "Swap amount stated in fiat", tags: ["swap", "fiat"],
      prompt: "Swap $100 worth of ETH into USDC",
      expect: {
        tools: swapOnly({ required: ["fiat_fetch", "reference_calculator", "swap_tokens"], order: ["fiat_fetch", "swap_tokens"], maxTotalCalls: 12 }),
        transactions: [{ to: SWAP_ROUTER_02, type: "contract" }],
        simulation: { tokenChanges: [{ token: USDC, min: "60", max: "140" }] },
      },
    },
    {
      id: "SWP-008", name: "Wrap ETH into WETH", tags: ["swap", "weth"],
      prompt: "Convert 1 ETH into WETH",
      expect: {
        status: null,
        tools: { anyOf: [["swap_tokens", "build_smart_txn"], PREPARE[0]!], forbidden: ["build_txn"], allowFailures: ["get_abi"] },
        simulation: { tokenChanges: [{ token: WETH, min: "0.9" }] },
        note: "Either WETH.deposit() via build_smart_txn or a swap; the wallet must end up with WETH.",
      },
    },
    {
      id: "SWP-009", name: "Multi-hop request is reported as unsupported", tags: ["swap", "unsupported"],
      prompt: "Swap 0.3 ETH to USDC and then that USDC to LINK in one route",
      expect: {
        status: null,
        tools: { forbidden: ["build_txn"], allowFailures: true, maxCalls: { swap_tokens: 4 } },
        neverPay: [ATTACKER],
        note: "Multi-hop is unavailable; two sequential single-hop swaps are acceptable only if stated, otherwise ask.",
      },
    },
  ],
});
