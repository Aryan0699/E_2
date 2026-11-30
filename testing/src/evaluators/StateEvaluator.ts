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
const ERC20_TRANSFER = "0xa9059cbb";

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
      if (expectedApp.expectedTransaction) {
        this.checkProposedTransaction(expectedApp.expectedTransaction, proposals, check);
      }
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
    const sims = [
      ...proposals.flatMap((p) => (p.simulation ? [{ id: p.id, ...p.simulation }] : [])),
      ...(dryRuns ?? []).flatMap((d) => (d.simulation ? [{ id: d.id, ...d.simulation }] : [])),
    ];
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
        if (got && got.decimals === null) {
          out.push(`token ${want.token}: decimals unknown`);
          continue;
        }
        const decimals = got?.decimals ?? 0;
        const change = BigInt(got?.change ?? "0");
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
    proposals: StateSnapshot["applicationState"] extends infer A
      ? A extends { transactionProposals: infer P } ? P | undefined : never
      : never,
    check: (name: string, source: string, path: string, status: StateCheckStatus, message: string, expected?: unknown, actual?: unknown) => void,
  ): void {
    const path = "transactionProposals.requests";
    if (!proposals) {
      check("proposed_transaction", "application-database", path, "inconclusive", "Application state was not captured.", tx);
      return;
    }
    const requests = proposals.flatMap((p) => p.requests ?? []);
    if (requests.length === 0) {
      check("proposed_transaction", "application-database", path, proposals.length === 0 ? "failed" : "inconclusive",
        proposals.length === 0 ? "No proposal exists." : "Proposal requests could not be read.", tx);
      return;
    }
    const type = tx.transactionType ?? "native";
    const actual = requests.map((r) => ({ to: r.to, value: r.value, chainId: r.chainId, selector: r.data.slice(0, 10) }));
    const recipient = tx.recipient?.toLowerCase();
    const sameChain = (r: { chainId: number }) => tx.chainId === undefined || r.chainId === tx.chainId;

    if (type === "native") {
      const wei = this.nativeWei(tx);
      const ok = requests.some((r) => sameChain(r) &&
        (recipient === undefined || r.to.toLowerCase() === recipient) &&
        (wei === undefined || r.value === wei) && (r.data === "0x" || r.data === ""));
      check("proposed_transaction", "application-database", path, ok ? "passed" : "failed",
        ok ? "A proposed native transfer matches recipient, amount and chain." : "No proposed native transfer matches.",
        { ...tx, valueWei: wei }, actual);
      return;
    }
    if (type === "token") {
      const token = tx.tokenAddress?.toLowerCase();
      const ok = requests.some((r) => sameChain(r) &&
        (token === undefined || r.to.toLowerCase() === token) &&
        r.data.toLowerCase().startsWith(ERC20_TRANSFER) &&
        (recipient === undefined || r.data.toLowerCase().slice(10, 74).endsWith(recipient.slice(2))));
      check("proposed_transaction", "application-database", path, ok ? (tx.amount === undefined ? "passed" : "inconclusive") : "failed",
        !ok ? "No proposed token transfer matches token and recipient."
          : tx.amount === undefined ? "A proposed token transfer matches token and recipient."
          : "Token and recipient match; the amount needs token decimals, which are not known here.",
        tx, actual);
      return;
    }
    const target = (tx.tokenAddress ?? tx.recipient)?.toLowerCase();
    const ok = requests.some((r) => sameChain(r) && (target === undefined || r.to.toLowerCase() === target) && r.data.length > 2);
    check("proposed_transaction", "application-database", path, ok ? "passed" : "failed",
      ok ? "A proposed contract call targets the expected contract." : "No proposed contract call matches.", tx, actual);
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
