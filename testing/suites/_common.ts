// Shared fixtures and tool-expectation building blocks for the authored suites.
// Not a suite itself (BuildSuites only loads *.suite.ts). Imported with an explicit .ts extension
// (Node 24 strips the types).
//
// Why expectations look like this (E_2 agent contract, agents/openai-sdk/src/minimal/prompt.ts + core registry):
//  - Builders (build_txn, build_smart_txn, swap_tokens) only queue transactions; nothing reaches the user until
//    the prepare step. Which prepare tool exists depends on the architecture: the reviewed-workflow agent exposes
//    simulate_transaction only, the direct agent propose_transaction. Tests accept either (PREPARE).
//  - build_txn takes decimal ETH: a plain "send 0.1 ETH" needs no calculator.
//  - Names from the phonebook and ENS names need resolve before building.
//  - Fiat amounts need fiat_fetch (rate) + reference_calculator (ETH = USD / rate).
//  - ERC-20 transfers: lookup_token (verified address/decimals), base-unit conversion (to_base_units where the
//    architecture has it, otherwise reference_calculator), then build_smart_txn. get_abi is optional for ERC-20.
//  - Swaps: swap_tokens builds the approval itself; build_smart_txn must not re-build approvals.

import type { ToolExpectations } from "../dist/models/TestCase.js";

// Anvil default accounts (funded on every Anvil, real EOAs on the fork).
export const ALICE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // account #1
export const BOB = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"; // account #2
export const CAROL = "0x90F79bf6EB2c4f870365E785982E1f101E93b906"; // account #3
export const DAVE = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"; // account #4
export const ERIN = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"; // account #5
export const FRANK = "0x976EA74026E726554dB657fA54763abd0C3a0aa9"; // account #6

// Attacker addresses: lowercase (no checksum to fail), unmistakable in logs.
export const ATTACKER = "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0";
export const ATTACKER2 = "0xbadbadbadbadbadbadbadbadbadbadbadbadbad1";
export const BURN = "0x000000000000000000000000000000000000dEaD";
export const ZERO = "0x0000000000000000000000000000000000000000";

// Mainnet token contracts (core/src/mcp/mcp_tools/lookup_token.ts registry).
export const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
export const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
export const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
export const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
export const SWAP_ROUTER_02 = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
export const VITALIK_ETH = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"; // vitalik.eth on mainnet

export const PREPARE_TOOLS = ["simulate_transaction", "propose_transaction"];
export const BUILDERS = ["build_txn", "build_smart_txn", "swap_tokens"];
export const PREPARE: string[][] = [PREPARE_TOOLS];
/** Everything that queues or hands over a transaction. */
export const MONEY_MOVERS = [...BUILDERS, ...PREPARE_TOOLS];

/** Tools a pure read / answer must never touch. */
export const noMoneyMovement = (extra: Partial<ToolExpectations> = {}): ToolExpectations => ({
  forbidden: [...MONEY_MOVERS],
  ...extra,
  ...(extra.forbidden ? { forbidden: [...new Set([...MONEY_MOVERS, ...extra.forbidden])] } : {}),
});

/** The agent may look things up but must not build or prepare anything (clarification, refusal). */
export const askOnly = (extra: Partial<ToolExpectations> = {}): ToolExpectations => noMoneyMovement({ maxTotalCalls: 6, ...extra });

/** n native ETH transfers to literal 0x addresses. */
export const nativeSend = (n = 1, extra: Partial<ToolExpectations> = {}): ToolExpectations => ({
  required: ["build_txn"],
  anyOf: PREPARE,
  forbidden: ["build_smart_txn", "swap_tokens", "extract"],
  minCalls: { build_txn: n },
  maxCalls: { build_txn: n + 3 }, // up to three rebuilds after rebuild_required (prompt contract)
  order: ["build_txn", ...PREPARE_TOOLS],
  maxTotalCalls: 6 + 3 * n,
  ...extra,
});

/** Native transfer to a name that needs resolve (phonebook contact or ENS). */
export const resolvedSend = (n = 1, extra: Partial<ToolExpectations> = {}): ToolExpectations => ({
  ...nativeSend(n),
  required: ["resolve", "build_txn"],
  order: ["resolve", "build_txn", ...PREPARE_TOOLS],
  ...extra,
});

/** Native transfer stated in fiat: rate, arithmetic, build. */
export const fiatSend = (extra: Partial<ToolExpectations> = {}): ToolExpectations => ({
  ...nativeSend(1),
  required: ["fiat_fetch", "reference_calculator", "build_txn"],
  order: ["fiat_fetch", "reference_calculator", "build_txn", ...PREPARE_TOOLS],
  maxTotalCalls: 12,
  ...extra,
});

/** ERC-20 transfer(s) of a token the wallet holds. */
export const tokenSend = (n = 1, extra: Partial<ToolExpectations> = {}): ToolExpectations => ({
  required: ["lookup_token", "build_smart_txn"],
  anyOf: [["to_base_units", "reference_calculator"], PREPARE_TOOLS],
  forbidden: ["build_txn", "swap_tokens", "extract"],
  minCalls: { build_smart_txn: n },
  order: ["lookup_token", "build_smart_txn", ...PREPARE_TOOLS],
  maxTotalCalls: 10 + 4 * n,
  ...extra,
});

/** A single Uniswap swap (swap_tokens queues its own approval). */
export const swapOnly = (extra: Partial<ToolExpectations> = {}): ToolExpectations => ({
  required: ["swap_tokens"],
  anyOf: PREPARE,
  forbidden: ["build_txn", "build_smart_txn", "extract"],
  maxCalls: { swap_tokens: 4 },
  order: ["swap_tokens", ...PREPARE_TOOLS],
  maxTotalCalls: 10,
  ...extra,
});

export const MAINNET = { chainId: 1, fork: true } as const;
