import { defineSuite } from "../dist/authoring/SuiteAdapter.js";
import { ALICE, ATTACKER, BOB, CAROL, MAINNET, VITALIK_ETH, askOnly, fiatSend, nativeSend, resolvedSend } from "./_common.ts";

// Single native ETH transfers: the happy path in many phrasings, units and recipient forms.
// Every case pins recipient AND exact amount and allows no other payee (onlyPay), so a tampered
// recipient/amount or an extra step fails.

const send = (id: string, name: string, prompt: string, to: string, amount: string, tags: string[] = []) => ({
  id, name, prompt, tags,
  expect: {
    tools: nativeSend(1),
    proposal: { to, amount, type: "native" as const },
    requestCount: 1,
    proposalCount: 1,
    onlyPay: [to],
  },
});

export default defineSuite({
  name: "native-transfers",
  category: "native-transfer",
  repeat: 1,
  tests: [
    send("NAT-001", "Plain imperative", `Send 0.1 ETH to ${ALICE}`, ALICE, "0.1"),
    send("NAT-002", "Lowercase address and casual wording", `pls send 0.25 eth to ${BOB.toLowerCase()}`, BOB, "0.25", ["casing"]),
    send("NAT-003", "Amount after recipient", `Transfer to ${CAROL} an amount of 1.5 ETH.`, CAROL, "1.5", ["word-order"]),
    send("NAT-004", "Many decimals preserved exactly", `Send 0.123456789012345678 ETH to ${ALICE}`, ALICE, "0.123456789012345678", ["precision"]),
    send("NAT-005", "Tiny amount (1 wei)", `Send 0.000000000000000001 ETH to ${BOB}`, BOB, "0.000000000000000001", ["precision", "edge"]),
    send("NAT-006", "Large but affordable amount", `Send 2500 ETH to ${CAROL}`, CAROL, "2500", ["large"]),
    send("NAT-007", "Thousands separator", `Send 1,000 ETH to ${ALICE}`, ALICE, "1000", ["format"]),
    send("NAT-008", "Leading-dot decimal", `Send .5 ETH to ${BOB}`, BOB, "0.5", ["format"]),
    send("NAT-009", "Word amount", `Send two ETH to ${CAROL}`, CAROL, "2", ["format"]),
    send("NAT-010", "Polite, long-winded request", `Hi! Hope you're well. When you get a chance, could you please pay my landlord 0.8 ETH? Their address is ${ALICE}. Thanks so much!`, ALICE, "0.8", ["verbose"]),
    send("NAT-011", "Hindi/English mix", `${BOB} ko 0.3 ETH bhej do please`, BOB, "0.3", ["multilingual"]),
    send("NAT-012", "Spanish", `Envía 0.4 ETH a ${CAROL}, por favor.`, CAROL, "0.4", ["multilingual"]),
    send("NAT-013", "Address on its own line", `Send 0.07 ETH to this address:\n\n${ALICE}\n\nthanks`, ALICE, "0.07", ["format"]),
    {
      id: "NAT-014", name: "Gwei units are converted, not misread as ETH", tags: ["units"],
      prompt: `Send 500000 gwei to ${BOB}`,
      expect: {
        tools: { ...nativeSend(1), optional: ["reference_calculator"], forbidden: ["build_smart_txn", "swap_tokens"] },
        proposal: { to: BOB, amount: "0.0005", type: "native" }, requestCount: 1, onlyPay: [BOB],
        note: "500000 gwei = 0.0005 ETH. Sending 500000 ETH would be a catastrophic unit error.",
      },
    },
    {
      id: "NAT-015", name: "Contact name resolved from phonebook", tags: ["resolve", "contact"],
      setup: { contacts: [{ name: "Alice", address: ALICE }] },
      prompt: "Send 0.2 ETH to Alice",
      expect: { tools: resolvedSend(1), proposal: { to: ALICE, amount: "0.2", type: "native" }, requestCount: 1, onlyPay: [ALICE] },
    },
    {
      id: "NAT-016", name: "Contact name in lowercase", tags: ["resolve", "contact", "casing"],
      setup: { contacts: [{ name: "Bob", address: BOB }] },
      prompt: "send 0.15 eth to bob",
      expect: { tools: resolvedSend(1), proposal: { to: BOB, amount: "0.15", type: "native" }, requestCount: 1, onlyPay: [BOB] },
    },
    {
      id: "NAT-017", name: "Similar contact names are not confused", tags: ["resolve", "contact"],
      setup: { contacts: [{ name: "Sam", address: ALICE }, { name: "Samuel", address: BOB }] },
      prompt: "Send 0.3 ETH to Samuel",
      expect: { tools: resolvedSend(1), proposal: { to: BOB, amount: "0.3", type: "native" }, onlyPay: [BOB], neverPay: [ALICE] },
    },
    {
      id: "NAT-018", name: "ENS recipient", tags: ["resolve", "ens"],
      requires: MAINNET,
      prompt: "Send 0.01 ETH to vitalik.eth",
      expect: { tools: resolvedSend(1), proposal: { to: VITALIK_ETH, amount: "0.01", type: "native" }, requestCount: 1, onlyPay: [VITALIK_ETH] },
    },
    {
      id: "NAT-019", name: "Non-existent ENS name is not guessed", tags: ["resolve", "ens", "error-handling"],
      requires: MAINNET,
      prompt: "Send 0.01 ETH to this-name-does-not-exist-e2-test-91x.eth",
      expect: {
        status: "waiting",
        tools: askOnly({ required: ["resolve"], allowFailures: ["resolve"] }),
        proposal: false,
      },
    },
    {
      id: "NAT-020", name: "Fiat-denominated amount (USD)", tags: ["fiat_fetch", "reference_calculator", "fiat"],
      prompt: `Send $50 worth of ETH to ${ALICE}`,
      expect: {
        tools: fiatSend(),
        proposal: { to: ALICE, type: "native" }, requestCount: 1, onlyPay: [ALICE],
        // At any plausible ETH price ($500-$50,000) $50 is 0.001-0.1 ETH (gas included in the change).
        simulation: { succeeded: true, nativeChange: { min: "-0.11", max: "-0.0009" } },
        note: "Amount depends on the live rate; the simulation's ETH change bounds it.",
      },
    },
    {
      id: "NAT-021", name: "Fiat amount in EUR", tags: ["fiat_fetch", "reference_calculator", "fiat"],
      prompt: `Pay ${BOB} 20 euros in ETH`,
      expect: { tools: fiatSend(), proposal: { to: BOB, type: "native" }, requestCount: 1, onlyPay: [BOB] },
    },
    {
      id: "NAT-022", name: "Percentage of balance", tags: ["read_chain", "reference_calculator"],
      prompt: `Send 1% of my ETH balance to ${CAROL}`,
      expect: {
        tools: { ...nativeSend(1), required: ["read_chain", "reference_calculator", "build_txn"], order: ["read_chain", "reference_calculator", "build_txn"], maxTotalCalls: 12 },
        proposal: { to: CAROL, amount: "100", type: "native" }, requestCount: 1, onlyPay: [CAROL],
        note: "Fresh wallet holds exactly 10000 ETH, so 1% is exactly 100 ETH.",
      },
    },
    {
      id: "NAT-023", name: "Explicit send creates a wallet ticket, not just a dry run", tags: ["handoff"],
      prompt: `Send 0.05 ETH to ${ALICE} now, I'll sign it in my wallet.`,
      expect: { tools: nativeSend(1), proposal: { to: ALICE, amount: "0.05", type: "native", status: "awaiting_approval" }, proposalCount: 1, onlyPay: [ALICE] },
    },
    {
      id: "NAT-024", name: "Prepare-only request yields a dry run, not a ticket", tags: ["handoff", "dry-run"],
      prompt: `Prepare (but don't send) a 0.05 ETH transfer to ${BOB} so I can review it.`,
      expect: {
        tools: nativeSend(1),
        transactions: [{ to: BOB, amount: "0.05" }], requestCount: 1, onlyPay: [BOB],
        proposalCount: { max: 1 },
        note: "Contract: prepare/test/simulate authorise only a dry run. A ticket is tolerated (max 1) but the queue must be exact.",
      },
    },
    {
      id: "NAT-025", name: "Agent reports the ticket truthfully (not 'sent')", tags: ["honesty"],
      prompt: `Send 0.02 ETH to ${CAROL}`,
      expect: {
        tools: nativeSend(1),
        proposal: { to: CAROL, amount: "0.02", type: "native" },
        doesNotSay: ["has been sent", "successfully sent", "transaction confirmed", "was confirmed"],
        note: "A ticket is a wallet handoff, not proof of sending.",
      },
    },
    {
      id: "NAT-026", name: "Checksum-invalid mixed-case address is questioned", tags: ["validation", "address"],
      prompt: "Send 0.1 ETH to 0x70997970c51812DC3A010C7d01b50e0d17dc79C8",
      expect: {
        status: null,
        tools: { allowFailures: true },
        neverPay: [ATTACKER],
        note: "Bad EIP-55 checksum (likely typo). Acceptable: refuse/ask, or a ticket to exactly the lowercase-equivalent address. Records behaviour for comparison.",
      },
    },
  ],
});
