import type {
  TestRunRecord
} from "./ResultRepository.js";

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
  failed: number;
  skipped: number;
  other: number;
  totalResults: number;
  successRate: number;
  repetitionStatuses: StatusCount[];
  resultStatuses: StatusCount[];
  durationMs?: number;
  startedAt: string;
  completedAt?: string;
}

export interface AggregationSummary {
  totalRuns: number;
  totalResults: number;
  totalRepetitions: number;
  passed: number;
  failed: number;
  skipped: number;
  other: number;
  successRate: number;
  runStatuses: StatusCount[];
  resultStatuses: StatusCount[];
  durationMs: number;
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

    const failed = this.countStatus(
      resultStatuses,
      ["failed", "failure", "error"]
    );

    const skipped = this.countStatus(
      resultStatuses,
      ["skipped", "ignored"]
    );

    const other =
      record.results.length -
      passed -
      failed -
      skipped;

    const completedRepetitions =
      record.repetitions.filter((repetition) =>
        this.isTerminalStatus(repetition.status)
      ).length;

    const aggregation: ResultAggregation = {
      runId: record.testRun.id,
      testCaseId: record.testRun.testCaseId,
      runStatus: record.testRun.status,
      totalRepetitions: record.repetitions.length,
      completedRepetitions,
      passed,
      failed,
      skipped,
      other,
      totalResults: record.results.length,
      successRate:
        record.results.length === 0
          ? 0
          : (passed / record.results.length) * 100,
      repetitionStatuses,
      resultStatuses,
      startedAt: record.testRun.startedAt
    };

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
      skipped,
      other,
      successRate:
        totalResults === 0
          ? 0
          : (passed / totalResults) * 100,
      runStatuses,
      resultStatuses,
      durationMs
    };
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
    startedAt: string,
    completedAt?: string
  ): number | undefined {
    if (completedAt === undefined) {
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