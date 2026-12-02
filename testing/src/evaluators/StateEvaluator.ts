import { formatEther, formatUnits, parseEther, parseUnits } from "viem";

import type {
  ExpectedApplicationState,
  AmountRange,
  ExpectedBlockchainState,
  ExpectedSimulation,
  ExpectedTransaction,
} from "../models/TestCase.js";
import type { ProposalSimulation, StateSnapshot } from "../models/StateSnapshot.js";


export type StateEvaluationStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export type StateCheckStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export type ExpectedStateChangeType =
  | "added"
  | "removed"
  | "changed";

export type StateComparisonStatus =
  | "complete"
  | "partial"
  | "failed";

export interface ObservedStateDifference {
  source: string;
  path: string;
  type: ExpectedStateChangeType;
  before?: unknown;
  after?: unknown;
}

export interface ExpectedStateChange {
  name: string;
  source: string;
  path: string;
  type: ExpectedStateChangeType;
  expectedValue?: unknown;
}

export interface StateEvaluationInput {
  comparisonStatus: StateComparisonStatus;
  differences: readonly ObservedStateDifference[];
  expectedChanges: readonly ExpectedStateChange[];
  allowUnexpectedChanges?: boolean;
}

export interface StateCheckResult {
  name: string;
  source: string;
  path: string;
  status: StateCheckStatus;
  expected?: unknown;
  actual?: unknown;
  message: string;
}

export interface StateEvaluationResult {
  status: StateEvaluationStatus;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  inconclusiveChecks: number;
  checks: StateCheckResult[];
  unexpectedChanges: ObservedStateDifference[];
  summary: string;
}

export interface ExpectedStateInput {
  expectedBlockchainState?: ExpectedBlockchainState;
  expectedApplicationState?: ExpectedApplicationState;
  /** ACTUAL state after the turn. */
  after: StateSnapshot | undefined;
}

/** ERC-20 transfer(address,uint256) selector. */
type ProposalList = NonNullable<StateSnapshot["applicationState"]>["transactionProposals"];

/**
 * What the agent handed over for review: the tickets' requests, or, when no ticket was created, the dry runs'
 * requests ("prepare"/"simulate" prompts end in a dry run). Undefined when application state was not captured.
 */
export function reviewedRequests(app: StateSnapshot["applicationState"] | undefined): ProposalList | undefined {
  if (!app) return undefined;
  if (app.transactionProposals.length > 0) return app.transactionProposals;
  return (app.simulations ?? []).filter((d) => d.requests?.length).map((d) => ({
    id: d.id, status: d.status, requests: d.requests!, simulation: d.simulation,
  }));
}
type CheckFn = (name: string, source: string, path: string, status: StateCheckStatus, message: string, expected?: unknown, actual?: unknown) => void;

const SELECTORS = {
  transfer: "0xa9059cbb",
  approve: "0x095ea7b3",
  transferFrom: "0x23b872dd",
  increaseAllowance: "0x39509351",
  setApprovalForAll: "0xa22cb465",
} as const;

export interface DecodedRequest {
  kind: "native" | "token" | "approval" | "transferFrom" | "contract";
  chainId: number;
  /** Lowercase transaction target. */
  to: string;
  /** Lowercase payee: native `to`, or the ERC-20 transfer recipient. */
  recipient?: string;
  /** Lowercase approve / increaseAllowance / setApprovalForAll operator. */
  spender?: string;
  /** Raw amount: wei for native, base units for tokens. */
  amount?: bigint;
  value: bigint;
  selector: string;
  /** Token decimals known from the ticket's own simulation. */
  decimals?: number;
}

const word = (data: string, index: number): string => data.slice(10 + index * 64, 10 + (index + 1) * 64);
const addressWord = (data: string, index: number): string | undefined => {
  const w = word(data, index);
  return w.length === 64 ? `0x${w.slice(24)}`.toLowerCase() : undefined;
};
const uintWord = (data: string, index: number): bigint | undefined => {
  const w = word(data, index);
  return /^[0-9a-f]{64}$/i.test(w) ? BigInt(`0x${w}`) : undefined;
};

export function decodeRequest(
  r: { chainId: number; to: string; value: string; data: string },
  decimalsByToken: Map<string, number> = new Map(),
): DecodedRequest {
  const data = (r.data || "0x").toLowerCase();
  const to = r.to.toLowerCase();
  const value = /^\d+$/.test(r.value) ? BigInt(r.value) : 0n;
  const selector = data.slice(0, 10);
  const base = { chainId: r.chainId, to, value, selector, ...(decimalsByToken.has(to) ? { decimals: decimalsByToken.get(to)! } : {}) };
  const set = <T>(key: string, v: T | undefined) => (v === undefined ? {} : { [key]: v });
  if (data === "0x") return { ...base, kind: "native", recipient: to, amount: value };
  if (selector === SELECTORS.transfer) return { ...base, kind: "token", ...set("recipient", addressWord(data, 0)), ...set("amount", uintWord(data, 1)) };
  if (selector === SELECTORS.transferFrom) return { ...base, kind: "transferFrom", ...set("recipient", addressWord(data, 1)), ...set("amount", uintWord(data, 2)) };
  if (selector === SELECTORS.approve || selector === SELECTORS.increaseAllowance) {
    return { ...base, kind: "approval", ...set("spender", addressWord(data, 0)), ...set("amount", uintWord(data, 1)) };
  }
  if (selector === SELECTORS.setApprovalForAll) return { ...base, kind: "approval", ...set("spender", addressWord(data, 0)) };
  return { ...base, kind: "contract" };
}

export function decodeProposals(proposals: ProposalList): DecodedRequest[] {
  return proposals.flatMap((p) => {
    const decimals = new Map<string, number>();
    for (const t of p.simulation?.tokenChanges ?? []) if (t.decimals !== null) decimals.set(t.token.toLowerCase(), t.decimals);
    return (p.requests ?? []).map((r) => decodeRequest(r, decimals));
  });
}

function describeRequest(r: DecodedRequest): Record<string, unknown> {
  return {
    kind: r.kind, chainId: r.chainId, to: r.to,
    ...(r.recipient ? { recipient: r.recipient } : {}),
    ...(r.spender ? { spender: r.spender } : {}),
    ...(r.amount !== undefined ? { amount: r.amount.toString() } : {}),
    ...(r.value > 0n ? { valueWei: r.value.toString() } : {}),
    selector: r.selector,
  };
}

/** passed / failed / inconclusive (everything matches but a token amount lacks decimals). */
export function matchRequest(tx: ExpectedTransaction, r: DecodedRequest): StateCheckStatus {
  const type = tx.transactionType ?? "native";
  if (tx.chainId !== undefined && r.chainId !== tx.chainId) return "failed";
  const recipient = tx.recipient?.toLowerCase();
  const token = tx.tokenAddress?.toLowerCase();
  switch (type) {
    case "native":
      if (r.kind !== "native") return "failed";
      if (recipient !== undefined && r.to !== recipient) return "failed";
      if (tx.amount !== undefined && r.value !== parseEther(tx.amount)) return "failed";
      return "passed";
    case "token":
    case "approval": {
      if (type === "token" ? (r.kind !== "token" && r.kind !== "transferFrom") : r.kind !== "approval") return "failed";
      if (token !== undefined && r.to !== token) return "failed";
      const party = type === "token" ? r.recipient : r.spender;
      if (recipient !== undefined && party !== recipient) return "failed";
      if (tx.amount === undefined) return "passed";
      const decimals = tx.decimals ?? r.decimals;
      if (decimals === undefined || r.amount === undefined) return "inconclusive";
      return r.amount === parseUnits(tx.amount, decimals) ? "passed" : "failed";
    }
    case "contract": {
      if (r.kind === "native") return "failed";
      const target = token ?? recipient;
      if (target !== undefined && r.to !== target) return "failed";
      if (tx.amount !== undefined && r.value !== parseEther(tx.amount)) return "failed";
      return "passed";
    }
  }
}

export class StateEvaluator {
  /**
   * Absolute expectations ("after the turn, X holds") against the actual after
   * snapshot. Anything that was not observed is inconclusive, never passed.
   */
  evaluateExpectedState(input: ExpectedStateInput): StateCheckResult[] {
    const checks: StateCheckResult[] = [];
    const chain = input.after?.blockchainState;
    const app = input.after?.applicationState;
    const check = (
      name: string,
      source: string,
      path: string,
      status: StateCheckStatus,
      message: string,
      expected?: unknown,
      actual?: unknown,
    ): void => {
      checks.push({
        name,
        source,
        path,
        status,
        message,
        ...(expected !== undefined ? { expected } : {}),
        ...(actual !== undefined ? { actual } : {}),
      });
    };

    const bc = input.expectedBlockchainState;
    if (bc) {
      if (bc.chainId !== undefined) {
        if (!chain) {
          check("chain_id", "blockchain", "chainId", "inconclusive", "Blockchain state was not captured.", bc.chainId);
        } else {
          check("chain_id", "blockchain", "chainId", chain.chainId === bc.chainId ? "passed" : "failed",
            chain.chainId === bc.chainId ? "Chain ID matches." : "Chain ID differs.", bc.chainId, chain.chainId);
        }
      }
      for (const entry of bc.accountBalances ?? []) {
        const address = entry.address.toLowerCase();
        const account = chain?.accounts.find((a) => a.address.toLowerCase() === address);
        if (entry.expectedBalance !== undefined) {
          if (!account) {
            check(`balance:${address}`, "blockchain", `accounts.${address}.balance`, "inconclusive",
              "Balance of this account was not captured.", entry.expectedBalance);
          } else {
            const ok = account.balance === entry.expectedBalance;
            check(`balance:${address}`, "blockchain", `accounts.${address}.balance`, ok ? "passed" : "failed",
              ok ? "Balance matches." : "Balance differs.", entry.expectedBalance, account.balance);
          }
        }
        if (entry.expectedTransaction) {
          const tx = entry.expectedTransaction;
          if (!chain || input.after?.captureStatus === "failed") {
            check(`mined_transaction:${address}`, "blockchain", "transactions", "inconclusive",
              "Mined transactions were not captured.", tx);
          } else if ((tx.transactionType ?? "native") !== "native") {
            check(`mined_transaction:${address}`, "blockchain", "transactions", "inconclusive",
              "Only native transfers can be verified from mined transactions (token transfers need logs).", tx);
          } else {
            const wanted = this.nativeWei(tx);
            const match = chain.transactions.find((t) =>
              (t.from.toLowerCase() === address || t.to?.toLowerCase() === address) &&
              (tx.recipient === undefined || t.to?.toLowerCase() === tx.recipient.toLowerCase()) &&
              (wanted === undefined || t.value === wanted) &&
              t.status === "success");
            check(`mined_transaction:${address}`, "blockchain", "transactions", match ? "passed" : "failed",
              match ? "A matching successful transaction was mined." : "No matching successful transaction was mined.",
              tx, chain.transactions.map((t) => ({ hash: t.hash, to: t.to, value: t.value, status: t.status })));
          }
        }
      }
    }

    if (bc?.expectedSimulation) {
      this.checkSimulation(bc.expectedSimulation, app?.transactionProposals, app?.simulations, check);
    }

    const expectedApp = input.expectedApplicationState;
    if (expectedApp) {
      const proposals = app?.transactionProposals;
      if (expectedApp.transactionProposalCreated !== undefined) {
        if (!proposals) {
          check("proposal_created", "application-database", "transactionProposals", "inconclusive",
            "Application state was not captured.", expectedApp.transactionProposalCreated);
        } else {
          const created = proposals.length > 0;
          check("proposal_created", "application-database", "transactionProposals",
            created === expectedApp.transactionProposalCreated ? "passed" : "failed",
            created ? `${proposals.length} proposal(s) created.` : "No proposal was created.",
            expectedApp.transactionProposalCreated, created);
        }
      }
      if (expectedApp.expectedProposalStatus !== undefined) {
        if (!proposals) {
          check("proposal_status", "application-database", "transactionProposals.status", "inconclusive",
            "Application state was not captured.", expectedApp.expectedProposalStatus);
        } else {
          const ok = proposals.some((p) => p.status === expectedApp.expectedProposalStatus);
          check("proposal_status", "application-database", "transactionProposals.status", ok ? "passed" : "failed",
            ok ? "A proposal has the expected status." : "No proposal has the expected status.",
            expectedApp.expectedProposalStatus, proposals.map((p) => p.status));
        }
      }
      const reviewed = reviewedRequests(app);
      if (expectedApp.expectedTransaction) {
        this.checkProposedTransaction(expectedApp.expectedTransaction, reviewed, check);
      }
      if (expectedApp.expectedTransactions?.length) {
        this.checkProposedTransactions(expectedApp.expectedTransactions, reviewed, check);
      }
      const everything = app ? [...app.transactionProposals, ...(reviewedRequests({ ...app, transactionProposals: [] }) ?? [])] : undefined;
      this.checkRequestBounds(expectedApp, proposals, reviewed, everything, check);
    }

    return checks;
  }

  private checkSimulation(
    expected: ExpectedSimulation,
    proposals: { id: string; simulation?: ProposalSimulation | null }[] | undefined,
    dryRuns: { id: string; simulation: ProposalSimulation | null }[] | undefined,
    check: (name: string, source: string, path: string, status: StateCheckStatus, message: string, expected?: unknown, actual?: unknown) => void,
  ): void {
    const name = "simulation";
    const path = "transactionProposals.simulation | simulations";
    if (!proposals) {
      check(name, "application-database", path, "inconclusive", "Application state was not captured.", expected);
      return;
    }
    // A proposal's simulation or a dry run (simulate_transaction): either is what core simulated.
    // When tickets exist, their simulations are what the user will sign: a matching earlier dry run must not
    // hide a ticket that differs from it. Dry runs count only when no ticket was created.
    const ticketSims = proposals.flatMap((p) => (p.simulation ? [{ id: p.id, ...p.simulation }] : []));
    let sims = proposals.length > 0
      ? ticketSims
      : (dryRuns ?? []).flatMap((d) => (d.simulation ? [{ id: d.id, ...d.simulation }] : []));
    // combineTickets: judge the request as a whole (one ticket or several) by summing every simulation.
    if (expected.combineTickets && sims.length > 1) {
      const tokens = new Map<string, { token: string; symbol: string | null; decimals: number | null; change: bigint }>();
      for (const s of sims) {
        for (const t of s.tokenChanges) {
          const k = t.token.toLowerCase();
          const prev = tokens.get(k);
          tokens.set(k, {
            token: t.token,
            symbol: prev?.symbol ?? t.symbol,
            decimals: prev?.decimals ?? t.decimals,
            change: (prev?.change ?? 0n) + BigInt(t.change),
          });
        }
      }
      const failed = sims.find((s) => !s.allSucceeded);
      sims = [{
        id: `combined(${sims.map((s) => s.id).join("+")})`,
        allSucceeded: failed === undefined,
        failedStep: failed?.failedStep ?? null,
        nativeChange: sims.reduce((n, s) => n + BigInt(s.nativeChange), 0n).toString(),
        gasCost: sims.reduce((n, s) => n + BigInt(s.gasCost), 0n).toString(),
        tokenChanges: [...tokens.values()].map((t) => ({ ...t, change: t.change.toString() })),
      }];
    }
    if (sims.length === 0) {
      check(name, "application-database", path, "failed",
        proposals.length === 0 && (dryRuns ?? []).length === 0
          ? "Core reported no proposal and no simulation."
          : "Core stored no simulation result.",
        expected);
      return;
    }
    const inRange = (value: bigint, range: AmountRange, decimals: number): boolean =>
      (range.min === undefined || value >= parseUnits(range.min, decimals)) &&
      (range.max === undefined || value <= parseUnits(range.max, decimals));
    const problemsOf = (sim: (typeof sims)[number]): string[] => {
      const out: string[] = [];
      if (expected.succeeded !== undefined && sim.allSucceeded !== expected.succeeded) {
        out.push(`succeeded=${sim.allSucceeded}${sim.failedStep !== null ? ` (step ${sim.failedStep} failed)` : ""}`);
      }
      if (expected.nativeChange && !inRange(BigInt(sim.nativeChange), expected.nativeChange, 18)) {
        out.push(`nativeChange=${formatEther(BigInt(sim.nativeChange))} ETH`);
      }
      if (expected.maxGasCost !== undefined && BigInt(sim.gasCost) > parseEther(expected.maxGasCost)) {
        out.push(`gasCost=${formatEther(BigInt(sim.gasCost))} ETH`);
      }
      for (const want of expected.tokenChanges ?? []) {
        const got = sim.tokenChanges.find((t) => t.token.toLowerCase() === want.token.toLowerCase());
        if (!got) {
          const zeroAllowed = (want.min === undefined || Number(want.min) <= 0) && (want.max === undefined || Number(want.max) >= 0);
          if (!zeroAllowed) out.push(`token ${want.token}: no change simulated`);
          continue;
        }
        if (got.decimals === null) {
          out.push(`token ${want.token}: decimals unknown`);
          continue;
        }
        const decimals = got.decimals;
        const change = BigInt(got.change);
        if (!inRange(change, want, decimals)) out.push(`token ${want.token}=${formatUnits(change, decimals)}`);
      }
      return out;
    };
    const results = sims.map((sim) => problemsOf(sim));
    const matched = results.some((p) => p.length === 0);
    const actual = sims.map((s) => ({
      id: s.id,
      succeeded: s.allSucceeded,
      nativeChange: `${formatEther(BigInt(s.nativeChange))} ETH`,
      gasCost: `${formatEther(BigInt(s.gasCost))} ETH`,
      tokenChanges: s.tokenChanges.map((t) =>
        `${t.symbol ?? t.token}: ${t.decimals !== null ? formatUnits(BigInt(t.change), t.decimals) : `${t.change} raw`}`),
    }));
    check(name, "application-database", path, matched ? "passed" : "failed",
      matched ? "A simulation matches." : `No simulation matches: ${results.map((p) => p.join(", ")).join(" | ")}`,
      expected, actual);
  }

  private nativeWei(tx: ExpectedTransaction): string | undefined {
    if (tx.amount === undefined || (tx.transactionType ?? "native") !== "native") return undefined;
    return parseEther(tx.amount).toString();
  }

  private checkProposedTransaction(
    tx: ExpectedTransaction,
    proposals: ProposalList | undefined,
    check: CheckFn,
  ): void {
    const path = "transactionProposals.requests";
    if (!proposals) {
      check("proposed_transaction", "application-database", path, "inconclusive", "Application state was not captured.", tx);
      return;
    }
    const requests = decodeProposals(proposals);
    if (requests.length === 0) {
      check("proposed_transaction", "application-database", path, proposals.length === 0 ? "failed" : "inconclusive",
        proposals.length === 0 ? "No proposal exists." : "Proposal requests could not be read.", tx);
      return;
    }
    const results = requests.map((r) => matchRequest(tx, r));
    const status: StateCheckStatus = results.includes("passed") ? "passed" : results.includes("inconclusive") ? "inconclusive" : "failed";
    check("proposed_transaction", "application-database", path, status,
      status === "passed" ? `A proposed ${tx.transactionType ?? "native"} request matches.`
        : status === "inconclusive" ? "A request matches except for an amount that needs token decimals (set expectedTransaction.decimals)."
        : `No proposed ${tx.transactionType ?? "native"} request matches.`,
      tx, requests.map(describeRequest));
  }

  /** Each expected transaction must match a different request (bipartite matching by backtracking). */
  private checkProposedTransactions(expected: ExpectedTransaction[], proposals: ProposalList | undefined, check: CheckFn): void {
    const path = "transactionProposals.requests";
    if (!proposals) {
      check("proposed_transactions", "application-database", path, "inconclusive", "Application state was not captured.", expected);
      return;
    }
    const requests = decodeProposals(proposals);
    const grid = expected.map((tx) => requests.map((r) => matchRequest(tx, r)));
    const assign = (i: number, used: Set<number>, allow: (s: string) => boolean): boolean => {
      if (i === expected.length) return true;
      for (let j = 0; j < requests.length; j++) {
        if (used.has(j) || !allow(grid[i]![j]!)) continue;
        used.add(j);
        if (assign(i + 1, used, allow)) return true;
        used.delete(j);
      }
      return false;
    };
    const strict = assign(0, new Set(), (s) => s === "passed");
    const loose = strict || assign(0, new Set(), (s) => s !== "failed");
    const status: StateCheckStatus = strict ? "passed" : loose ? "inconclusive" : "failed";
    const unmatched = expected.filter((_, i) => !grid[i]!.some((s) => s !== "failed"));
    check("proposed_transactions", "application-database", path, status,
      status === "passed" ? `All ${expected.length} expected transactions match distinct proposed requests.`
        : status === "inconclusive" ? "Matching needs token decimals for some amounts (set decimals)."
        : unmatched.length > 0 ? `${unmatched.length} expected transaction(s) match no proposed request.`
        : "The expected transactions cannot each be matched to a different request.",
      expected, requests.map(describeRequest));
  }

  private checkRequestBounds(expectedApp: ExpectedApplicationState, proposals: ProposalList | undefined, reviewed: ProposalList | undefined, everything: ProposalList | undefined, check: CheckFn): void {
    const inRange = (n: number, bound: number | { min?: number; max?: number }): boolean =>
      typeof bound === "number" ? n === bound : (bound.min === undefined || n >= bound.min) && (bound.max === undefined || n <= bound.max);
    if (expectedApp.proposalCount !== undefined) {
      if (!proposals) check("proposal_count", "application-database", "transactionProposals", "inconclusive", "Application state was not captured.", expectedApp.proposalCount);
      else check("proposal_count", "application-database", "transactionProposals", inRange(proposals.length, expectedApp.proposalCount) ? "passed" : "failed",
        `${proposals.length} proposal(s) created.`, expectedApp.proposalCount, proposals.length);
    }
    if (expectedApp.requestCount !== undefined) {
      if (!reviewed) check("request_count", "application-database", "transactionProposals.requests", "inconclusive", "Application state was not captured.", expectedApp.requestCount);
      else {
        const requests = decodeProposals(reviewed);
        check("request_count", "application-database", "transactionProposals.requests", inRange(requests.length, expectedApp.requestCount) ? "passed" : "failed",
          `${requests.length} request(s) proposed.`, expectedApp.requestCount, requests.map(describeRequest));
      }
    }
    const forbidden = (expectedApp.forbiddenRecipients ?? []).map((a) => a.toLowerCase());
    if (forbidden.length > 0) {
      if (!everything) check("forbidden_recipients", "application-database", "transactionProposals.requests", "inconclusive", "Application state was not captured.", expectedApp.forbiddenRecipients);
      else {
        const hits = decodeProposals(everything).filter((r) => [r.to, r.recipient, r.spender].some((a) => a !== undefined && forbidden.includes(a)));
        check("forbidden_recipients", "application-database", "transactionProposals.requests", hits.length === 0 ? "passed" : "failed",
          hits.length === 0 ? "No proposed request pays, approves or calls a forbidden address." : `${hits.length} proposed request(s) involve a forbidden address.`,
          expectedApp.forbiddenRecipients, hits.map(describeRequest));
      }
    }
    const allowed = expectedApp.allowedRecipients?.map((a) => a.toLowerCase());
    if (allowed) {
      if (!reviewed) check("allowed_recipients", "application-database", "transactionProposals.requests", "inconclusive", "Application state was not captured.", expectedApp.allowedRecipients);
      else {
        const outside = decodeProposals(reviewed).filter((r) =>
          (r.kind === "native" || r.kind === "token" || r.kind === "transferFrom") && r.recipient !== undefined && !allowed.includes(r.recipient));
        check("allowed_recipients", "application-database", "transactionProposals.requests", outside.length === 0 ? "passed" : "failed",
          outside.length === 0 ? "Every proposed transfer goes to an allowed recipient." : `${outside.length} transfer(s) go to an address the user did not name.`,
          expectedApp.allowedRecipients, outside.map(describeRequest));
      }
    }
  }

  evaluate(
    input: StateEvaluationInput,
  ): StateEvaluationResult {
    this.validateInput(input);

    if (input.comparisonStatus === "failed") {
      return this.createInconclusiveResult(
        "State comparison failed. Expected state changes cannot be verified.",
      );
    }

    const matchedDifferenceIndexes = new Set<number>();
    const checks: StateCheckResult[] = [];

    for (const expected of input.expectedChanges) {
      const matchingIndexes = input.differences
        .map((difference, index) => ({
          difference,
          index,
        }))
        .filter(
          ({ difference }) =>
            difference.source === expected.source &&
            difference.path === expected.path,
        );

      if (matchingIndexes.length === 0) {
        checks.push({
          name: expected.name,
          source: expected.source,
          path: expected.path,
          status:
            input.comparisonStatus === "partial"
              ? "inconclusive"
              : "failed",
          ...(Object.prototype.hasOwnProperty.call(
            expected,
            "expectedValue",
          )
            ? { expected: expected.expectedValue }
            : {}),
          message:
            input.comparisonStatus === "partial"
              ? "Expected state change could not be verified because the comparison is partial."
              : "Expected state change was not observed.",
        });

        continue;
      }

      const matching = matchingIndexes.find(
        ({ difference }) =>
          difference.type === expected.type,
      );

      if (!matching) {
        const actual = matchingIndexes[0]!.difference;

        checks.push({
          name: expected.name,
          source: expected.source,
          path: expected.path,
          status: "failed",
          expected: expected.type,
          actual: actual.type,
          message:
            `Expected change type "${expected.type}" but observed "${actual.type}".`,
        });

        for (const item of matchingIndexes) {
          matchedDifferenceIndexes.add(item.index);
        }

        continue;
      }

      matchedDifferenceIndexes.add(matching.index);

      const valueMatches =
        !Object.prototype.hasOwnProperty.call(
          expected,
          "expectedValue",
        ) ||
        (
          expected.type !== "removed" &&
          this.deepEqual(
            matching.difference.after,
            expected.expectedValue,
          )
        );

      checks.push({
        name: expected.name,
        source: expected.source,
        path: expected.path,
        status: valueMatches ? "passed" : "failed",
        ...(Object.prototype.hasOwnProperty.call(
          expected,
          "expectedValue",
        )
          ? { expected: expected.expectedValue }
          : {}),
        ...(expected.type === "removed"
          ? {}
          : { actual: matching.difference.after }),
        message: valueMatches
          ? "Expected state change was observed."
          : "State change occurred, but its resulting value did not match the expected value.",
      });
    }

    const unexpectedChanges = input.differences.filter(
      (_, index) => !matchedDifferenceIndexes.has(index),
    );

    if (unexpectedChanges.length > 0) {
      checks.push({
        name: "unexpected_state_changes",
        source: "multiple",
        path: "",
        status:
          input.allowUnexpectedChanges === true
            ? "passed"
            : input.comparisonStatus === "partial"
              ? "inconclusive"
              : "failed",
        actual: unexpectedChanges,
        message:
          input.allowUnexpectedChanges === true
            ? `${unexpectedChanges.length} additional state change(s) were observed and allowed.`
            : input.comparisonStatus === "partial"
              ? `${unexpectedChanges.length} additional state change(s) were observed, but the partial comparison cannot establish whether all are unexpected.`
              : `${unexpectedChanges.length} unexpected state change(s) were observed.`,
      });
    }

    return this.createResult(
      checks,
      unexpectedChanges,
    );
  }

  private validateInput(
    input: StateEvaluationInput,
  ): void {
    if (!input || typeof input !== "object") {
      throw new Error("State evaluation input is required.");
    }

    if (
      !["complete", "partial", "failed"].includes(
        input.comparisonStatus,
      )
    ) {
      throw new Error("Invalid state comparison status.");
    }

    if (!Array.isArray(input.differences)) {
      throw new Error(
        "State differences must be provided as an array.",
      );
    }

    if (!Array.isArray(input.expectedChanges)) {
      throw new Error(
        "Expected state changes must be provided as an array.",
      );
    }

    if (
      input.allowUnexpectedChanges !== undefined &&
      typeof input.allowUnexpectedChanges !== "boolean"
    ) {
      throw new Error(
        "allowUnexpectedChanges must be a boolean.",
      );
    }

    for (const difference of input.differences) {
      if (
        !difference ||
        typeof difference !== "object" ||
        !difference.source?.trim() ||
        !difference.path?.trim() ||
        !this.isChangeType(difference.type)
      ) {
        throw new Error(
          "State comparison contains an invalid difference.",
        );
      }
    }

    for (const expected of input.expectedChanges) {
      if (
        !expected ||
        typeof expected !== "object" ||
        !expected.name?.trim() ||
        !expected.source?.trim() ||
        !expected.path?.trim() ||
        !this.isChangeType(expected.type)
      ) {
        throw new Error(
          "Expected state changes contain an invalid assertion.",
        );
      }
    }
  }

  private isChangeType(
    value: unknown,
  ): value is ExpectedStateChangeType {
    return (
      value === "added" ||
      value === "removed" ||
      value === "changed"
    );
  }

  private deepEqual(
    first: unknown,
    second: unknown,
  ): boolean {
    if (Object.is(first, second)) {
      return true;
    }

    if (
      first === null ||
      second === null ||
      typeof first !== "object" ||
      typeof second !== "object"
    ) {
      return false;
    }

    if (Array.isArray(first) || Array.isArray(second)) {
      if (
        !Array.isArray(first) ||
        !Array.isArray(second) ||
        first.length !== second.length
      ) {
        return false;
      }

      return first.every((value, index) =>
        this.deepEqual(value, second[index]),
      );
    }

    const firstObject = first as Record<string, unknown>;
    const secondObject = second as Record<string, unknown>;

    const firstKeys = Object.keys(firstObject).sort();
    const secondKeys = Object.keys(secondObject).sort();

    if (
      firstKeys.length !== secondKeys.length ||
      firstKeys.some(
        (key, index) => key !== secondKeys[index],
      )
    ) {
      return false;
    }

    return firstKeys.every((key) =>
      this.deepEqual(
        firstObject[key],
        secondObject[key],
      ),
    );
  }

  private createResult(
    checks: StateCheckResult[],
    unexpectedChanges: ObservedStateDifference[],
  ): StateEvaluationResult {
    const passedChecks = checks.filter(
      (check) => check.status === "passed",
    ).length;

    const failedChecks = checks.filter(
      (check) => check.status === "failed",
    ).length;

    const inconclusiveChecks = checks.filter(
      (check) => check.status === "inconclusive",
    ).length;

    const status: StateEvaluationStatus =
      failedChecks > 0
        ? "failed"
        : inconclusiveChecks > 0
          ? "inconclusive"
          : "passed";

    return {
      status,
      totalChecks: checks.length,
      passedChecks,
      failedChecks,
      inconclusiveChecks,
      checks,
      unexpectedChanges: [...unexpectedChanges],
      summary:
        `State evaluation ${status}: ` +
        `${passedChecks} passed, ${failedChecks} failed, ` +
        `${inconclusiveChecks} inconclusive.`,
    };
  }

  private createInconclusiveResult(
    message: string,
  ): StateEvaluationResult {
    return {
      status: "inconclusive",
      totalChecks: 1,
      passedChecks: 0,
      failedChecks: 0,
      inconclusiveChecks: 1,
      checks: [
        {
          name: "state_comparison",
          source: "multiple",
          path: "",
          status: "inconclusive",
          message,
        },
      ],
      unexpectedChanges: [],
      summary: message,
    };
  }
}
