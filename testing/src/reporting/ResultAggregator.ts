import type {
  TestRunRecord
} from "./ResultRepository.js";
import {
  addSummaries,
  buildResultSummaries,
  emptySummary,
  type EvaluationSummary
} from "../models/TestResult.js";

export interface StatusCount {
  status: string;
  count: number;
}

export interface ResultAggregation {
  runId: string;
  testCaseId: string;
  runStatus: string;
  totalRepetitions: number;
  completedRepetitions: number;
  passed: number;
  /** Evaluated and at least one check failed. */
  failed: number;
  /** Could not be evaluated (execution error). */
  errored: number;
  /** Evaluated, nothing failed, but something could not be verified. */
  inconclusive: number;
  skipped: number;
  other: number;
  totalResults: number;
  successRate: number;
  /**
   * Share (0-100) of repetitions with the most common result signature
   * (status + failing checks). 100 means every repetition behaved the same.
   */
  stability: number;
  repetitionStatuses: StatusCount[];
  resultStatuses: StatusCount[];
  /** All checks across this run's results. */
  evaluation: EvaluationSummary;
  /** Redaction checks across this run's results (subset of evaluation). */
  redaction: EvaluationSummary;
  /** Per evaluator (check-name prefix: outcome, tool, state, redaction, consistency, ...). */
  categories: CategorySummary[];
  /** Every distinct check across the repetitions, with counts and expected/actual. */
  checks: CheckBreakdown[];
  durationMs?: number;
  /** Absent while the run is still pending (TestRun.startedAt is optional). */
  startedAt?: string;
  completedAt?: string;
}

export interface AggregationSummary {
  totalRuns: number;
  totalResults: number;
  totalRepetitions: number;
  passed: number;
  failed: number;
  errored: number;
  inconclusive: number;
  skipped: number;
  other: number;
  successRate: number;
  runStatuses: StatusCount[];
  resultStatuses: StatusCount[];
  evaluation: EvaluationSummary;
  redaction: EvaluationSummary;
  categories: CategorySummary[];
  durationMs: number;
}

export interface CategorySummary extends EvaluationSummary {
  category: string;
}

export interface CheckBreakdown {
  checkName: string;
  category: string;
  passed: number;
  failed: number;
  inconclusive: number;
  /** From the TestCase (redaction expectations carry a fingerprint, never the value). */
  expected?: unknown;
  /** Observed value of the most recent repetition. */
  lastActual?: unknown;
  lastMessage?: string;
}

export interface RunComparison {
  runs: ResultAggregation[];
  /** Checks whose pass rate (0-100, null = not evaluated in that run) differs between runs. */
  checkDifferences: { checkName: string; passRates: (number | null)[] }[];
}

export class ResultAggregator {
  aggregateRun(
    record: TestRunRecord
  ): ResultAggregation {
    this.validateRecord(record);

    const repetitionStatuses = this.countStatuses(
      record.repetitions
    );

    const resultStatuses = this.countStatuses(
      record.results
    );

    const passed = this.countStatus(
      resultStatuses,
      ["passed", "success", "succeeded"]
    );

    const failed = this.countStatus(resultStatuses, ["failed", "failure"]);
    const errored = this.countStatus(resultStatuses, ["error"]);
    const inconclusive = this.countStatus(resultStatuses, ["inconclusive"]);

    const skipped = this.countStatus(
      resultStatuses,
      ["skipped", "ignored"]
    );

    const other =
      record.results.length -
      passed -
      failed -
      errored -
      inconclusive -
      skipped;

    const completedRepetitions =
      record.repetitions.filter((repetition) =>
        this.isTerminalStatus(repetition.status)
      ).length;

    // Recomputed from evaluationDetails with the shared rule, so older records that lack
    // redactionSummary are counted exactly like new ones.
    let evaluation = emptySummary();
    let redaction = emptySummary();
    for (const result of record.results) {
      const summaries = buildResultSummaries(result.evaluationDetails ?? []);
      evaluation = addSummaries(evaluation, summaries.evaluationSummary);
      redaction = addSummaries(redaction, summaries.redactionSummary);
    }

    const checksByName = new Map<string, CheckBreakdown>();
    for (const result of record.results) {
      for (const check of result.evaluationDetails ?? []) {
        const entry = checksByName.get(check.checkName) ?? {
          checkName: check.checkName,
          category: check.checkName.split(":")[0] ?? "other",
          passed: 0,
          failed: 0,
          inconclusive: 0,
        };
        entry[check.status] += 1;
        if (check.expected !== undefined) entry.expected = check.expected;
        if (check.actual !== undefined) entry.lastActual = check.actual;
        if (check.message !== undefined) entry.lastMessage = check.message;
        checksByName.set(check.checkName, entry);
      }
    }
    const checks = [...checksByName.values()];

    const aggregation: ResultAggregation = {
      runId: record.testRun.id,
      testCaseId: record.testRun.testCaseId,
      runStatus: record.testRun.status,
      totalRepetitions: record.repetitions.length,
      completedRepetitions,
      passed,
      failed,
      errored,
      inconclusive,
      skipped,
      other,
      stability: this.calculateStability(record),
      totalResults: record.results.length,
      successRate:
        record.results.length === 0
          ? 0
          : (passed / record.results.length) * 100,
      repetitionStatuses,
      resultStatuses,
      evaluation,
      redaction,
      categories: this.summarizeCategories(checks),
      checks
    };

    if (record.testRun.startedAt !== undefined) {
      aggregation.startedAt = record.testRun.startedAt;
    }

    if (record.testRun.completedAt !== undefined) {
      aggregation.completedAt =
        record.testRun.completedAt;
    }

    const durationMs = this.calculateDuration(
      record.testRun.startedAt,
      record.testRun.completedAt
    );

    if (durationMs !== undefined) {
      aggregation.durationMs = durationMs;
    }

    return aggregation;
  }

  aggregateRuns(
    records: TestRunRecord[]
  ): AggregationSummary {
    if (!Array.isArray(records)) {
      throw new Error(
        "Run records must be supplied as an array."
      );
    }

    const aggregations = records.map((record) =>
      this.aggregateRun(record)
    );

    const runStatuses = this.countValues(
      aggregations.map((item) => item.runStatus)
    );

    const resultStatuses = this.countValues(
      aggregations.flatMap((item) =>
        item.resultStatuses.flatMap((status) =>
          Array.from(
            { length: status.count },
            () => status.status
          )
        )
      )
    );

    const totalResults = aggregations.reduce(
      (total, item) => total + item.totalResults,
      0
    );

    const passed = aggregations.reduce(
      (total, item) => total + item.passed,
      0
    );

    const failed = aggregations.reduce(
      (total, item) => total + item.failed,
      0
    );

    const skipped = aggregations.reduce(
      (total, item) => total + item.skipped,
      0
    );

    const other = aggregations.reduce(
      (total, item) => total + item.other,
      0
    );

    const totalRepetitions = aggregations.reduce(
      (total, item) => total + item.totalRepetitions,
      0
    );

    const durationMs = aggregations.reduce(
      (total, item) => total + (item.durationMs ?? 0),
      0
    );

    return {
      totalRuns: aggregations.length,
      totalResults,
      totalRepetitions,
      passed,
      failed,
      errored: aggregations.reduce((total, item) => total + item.errored, 0),
      inconclusive: aggregations.reduce((total, item) => total + item.inconclusive, 0),
      skipped,
      other,
      successRate:
        totalResults === 0
          ? 0
          : (passed / totalResults) * 100,
      runStatuses,
      resultStatuses,
      evaluation: aggregations.reduce(
        (total, item) => addSummaries(total, item.evaluation),
        emptySummary()
      ),
      redaction: aggregations.reduce(
        (total, item) => addSummaries(total, item.redaction),
        emptySummary()
      ),
      categories: this.summarizeCategories(aggregations.flatMap((item) => item.checks)),
      durationMs
    };
  }

  /**
   * Compares stored runs (no execution): per run its counts and rates, plus every
   * check whose pass rate differs between the runs.
   */
  compareRuns(records: TestRunRecord[]): RunComparison {
    if (records.length < 2) {
      throw new Error("At least two stored runs are needed for a comparison.");
    }
    const runs = records.map((record) => this.aggregateRun(record));
    const checkNames = new Set<string>();
    const rates = records.map((record) => {
      const byCheck = new Map<string, { passed: number; total: number }>();
      for (const result of record.results) {
        for (const check of result.evaluationDetails ?? []) {
          checkNames.add(check.checkName);
          const entry = byCheck.get(check.checkName) ?? { passed: 0, total: 0 };
          entry.total += 1;
          if (check.status === "passed") entry.passed += 1;
          byCheck.set(check.checkName, entry);
        }
      }
      return byCheck;
    });
    const checkDifferences = [...checkNames]
      .sort()
      .map((checkName) => ({
        checkName,
        passRates: rates.map((byCheck) => {
          const entry = byCheck.get(checkName);
          return entry ? (entry.passed / entry.total) * 100 : null;
        }),
      }))
      .filter((row) => new Set(row.passRates.map((rate) => (rate === null ? "n/a" : rate.toFixed(2)))).size > 1);
    return { runs, checkDifferences };
  }

  private summarizeCategories(checks: readonly CheckBreakdown[]): CategorySummary[] {
    const order = ["outcome", "tool", "state", "redaction", "consistency"];
    const byCategory = new Map<string, CategorySummary>();
    for (const check of checks) {
      const entry = byCategory.get(check.category) ?? {
        category: check.category,
        totalChecks: 0,
        passedChecks: 0,
        failedChecks: 0,
        inconclusiveChecks: 0,
      };
      entry.passedChecks += check.passed;
      entry.failedChecks += check.failed;
      entry.inconclusiveChecks += check.inconclusive;
      entry.totalChecks += check.passed + check.failed + check.inconclusive;
      byCategory.set(check.category, entry);
    }
    const rank = (category: string) => (order.includes(category) ? order.indexOf(category) : order.length);
    return [...byCategory.values()].sort((a, b) => rank(a.category) - rank(b.category) || a.category.localeCompare(b.category));
  }

  private calculateStability(record: TestRunRecord): number {
    if (record.results.length === 0) return 0;
    const counts = new Map<string, number>();
    for (const result of record.results) {
      const failing = (result.evaluationDetails ?? [])
        .filter((check) => check.status !== "passed")
        .map((check) => `${check.checkName}=${check.status}`)
        .sort()
        .join("|");
      const signature = `${result.status}#${failing}`;
      counts.set(signature, (counts.get(signature) ?? 0) + 1);
    }
    return (Math.max(...counts.values()) / record.results.length) * 100;
  }

  private countStatuses(
    items: Array<{ status: string }>
  ): StatusCount[] {
    return this.countValues(
      items.map((item) => item.status)
    );
  }

  private countValues(
    values: string[]
  ): StatusCount[] {
    const counts = new Map<string, number>();

    for (const value of values) {
      const status = String(value);

      counts.set(
        status,
        (counts.get(status) ?? 0) + 1
      );
    }

    return [...counts.entries()]
      .map(([status, count]) => ({
        status,
        count
      }))
      .sort((left, right) =>
        left.status.localeCompare(right.status)
      );
  }

  private countStatus(
    statuses: StatusCount[],
    acceptedStatuses: string[]
  ): number {
    const accepted = new Set(
      acceptedStatuses.map((status) =>
        status.toLowerCase()
      )
    );

    return statuses.reduce(
      (total, item) =>
        accepted.has(item.status.toLowerCase())
          ? total + item.count
          : total,
      0
    );
  }

  private isTerminalStatus(status: string): boolean {
    return [
      "completed",
      "passed",
      "failed",
      "cancelled",
      "skipped"
    ].includes(status.toLowerCase());
  }

  private calculateDuration(
    startedAt?: string,
    completedAt?: string
  ): number | undefined {
    if (startedAt === undefined || completedAt === undefined) {
      return undefined;
    }

    const start = Date.parse(startedAt);
    const end = Date.parse(completedAt);

    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      end < start
    ) {
      return undefined;
    }

    return end - start;
  }

  private validateRecord(
    record: TestRunRecord
  ): void {
    if (
      !record ||
      !record.testRun ||
      !Array.isArray(record.repetitions) ||
      !Array.isArray(record.results)
    ) {
      throw new Error(
        "Invalid test run record supplied for aggregation."
      );
    }
  }
}