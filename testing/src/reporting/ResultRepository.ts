import type { TestRun } from "../models/Testrun.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import type { TestResult } from "../models/TestResult.js";
import type { ExecutionEvidence } from "../models/ExecutionEvidence.js";
import type { ResultStore } from "./ResultStore.js";
import {
  sanitizeOutput,
  type RedactionAuditSummary
} from "../redaction/RedactionAudit.js";
import type { SensitiveDataRegistry } from "../redaction/SensitiveDataRegistry.js";

export interface TestRunRecord {
  testRun: TestRun;
  repetitions: TestRepetition[];
  results: TestResult[];
  evidence: ExecutionEvidence[];
  schemaVersion: number;
  savedAt: string;
  /** What was redacted from this record before it was written (counts only, no values). */
  redactionAudit?: RedactionAuditSummary;
}

export interface SaveRunOptions {
  /**
   * The test case's fixture values (SensitiveDataRegistry.fromExpectations). When given,
   * every value is replaced before writing and the write fails if any value survives.
   */
  sensitiveData?: SensitiveDataRegistry;
}

export interface ResultRepositoryOptions {
  store: ResultStore;
  clock?: () => Date;
}

export interface ResultQuery {
  testCaseId?: string;
  status?: string;
  startedAfter?: string;
  startedBefore?: string;
}

export class ResultRepositoryError extends Error {
  readonly code: string;
  readonly runId?: string;

  constructor(
    message: string,
    options: {
      code: string;
      runId?: string;
      cause?: unknown;
    }
  ) {
    super(message);
    this.name = "ResultRepositoryError";
    this.code = options.code;

    if (options.runId !== undefined) {
      this.runId = options.runId;
    }

    if (options.cause !== undefined) {
      Object.defineProperty(this, "cause", {
        value: options.cause,
        configurable: true,
        writable: true,
        enumerable: false
      });
    }
  }
}

export class ResultRepository {
  private readonly store: ResultStore;
  private readonly clock: () => Date;

  private readonly namespace = "runs";
  private readonly schemaVersion = 1;

  constructor(options: ResultRepositoryOptions) {
    if (!options?.store) {
      throw new Error(
        "Result repository requires a result store."
      );
    }

    this.store = options.store;
    this.clock = options.clock ?? (() => new Date());
  }

  async initialize(): Promise<void> {
    await this.store.initialize();
  }

  async saveRun(
    testRun: TestRun,
    repetitions: TestRepetition[],
    results: TestResult[],
    evidence: ExecutionEvidence[] = [],
    options: SaveRunOptions = {}
  ): Promise<TestRunRecord> {
    this.validateRunData(
      testRun,
      repetitions,
      results
    );

    if (!Array.isArray(evidence)) {
      throw new Error(
        "Execution evidence must be an array."
      );
    }

    let record: TestRunRecord = {
      testRun,
      repetitions: [...repetitions],
      results: [...results],
      evidence: [...evidence],
      schemaVersion: this.schemaVersion,
      savedAt: this.getTimestamp()
    };

    if (options.sensitiveData !== undefined) {
      const sanitized = sanitizeOutput(
        JSON.stringify(record),
        options.sensitiveData,
        "persisted-results",
        testRun.id
      );
      // Placeholders contain no quotes or backslashes, so the JSON stays valid.
      record = {
        ...(JSON.parse(sanitized.content) as TestRunRecord),
        redactionAudit: sanitized.audit
      };
    }

    try {
      await this.store.write(
        this.namespace,
        testRun.id,
        record
      );

      return record;
    } catch (error) {
      throw new ResultRepositoryError(
        `Failed to persist test run "${testRun.id}".`,
        {
          code: "RUN_SAVE_FAILED",
          runId: testRun.id,
          cause: error
        }
      );
    }
  }

  async getRun(
    runId: string
  ): Promise<TestRunRecord | undefined> {
    this.validateRunId(runId);

    let record: TestRunRecord | undefined;

    try {
      record = await this.store.read<TestRunRecord>(
        this.namespace,
        runId
      );
    } catch (error) {
      throw new ResultRepositoryError(
        `Failed to retrieve test run "${runId}".`,
        {
          code: "RUN_READ_FAILED",
          runId,
          cause: error
        }
      );
    }

    if (record === undefined || record === null) {
      return undefined;
    }

    this.validateStoredRecord(record, runId);

    return record;
  }

  async getRequiredRun(
    runId: string
  ): Promise<TestRunRecord> {
    const record = await this.getRun(runId);

    if (!record) {
      throw new ResultRepositoryError(
        `Test run "${runId}" was not found.`,
        {
          code: "RUN_NOT_FOUND",
          runId
        }
      );
    }

    return record;
  }

  async listRuns(
    query: ResultQuery = {}
  ): Promise<TestRunRecord[]> {
    const after = this.parseQueryDate(
      query.startedAfter,
      "startedAfter"
    );
    const before = this.parseQueryDate(
      query.startedBefore,
      "startedBefore"
    );

    const metadata = await this.store.list(
      this.namespace
    );

    const records: TestRunRecord[] = [];

    for (const item of metadata) {
      const record = await this.getRun(item.key);

      if (!record) {
        continue;
      }

      if (this.matchesQuery(record, query, after, before)) {
        records.push(record);
      }
    }

    return records.sort((left, right) => {
      const difference =
        this.getRunStartTime(right) -
        this.getRunStartTime(left);

      if (difference !== 0 && !Number.isNaN(difference)) {
        return difference;
      }

      return left.testRun.id.localeCompare(right.testRun.id);
    });
  }

  async getResults(
    runId: string
  ): Promise<TestResult[]> {
    const record = await this.getRequiredRun(runId);

    return [...record.results];
  }

  async getRepetitions(
    runId: string
  ): Promise<TestRepetition[]> {
    const record = await this.getRequiredRun(runId);

    return [...record.repetitions];
  }

  async getEvidence(
    runId: string
  ): Promise<ExecutionEvidence[]> {
    const record = await this.getRequiredRun(runId);

    return [...record.evidence];
  }

  async deleteRun(
    runId: string
  ): Promise<boolean> {
    this.validateRunId(runId);

    try {
      return await this.store.delete(
        this.namespace,
        runId
      );
    } catch (error) {
      throw new ResultRepositoryError(
        `Failed to delete test run "${runId}".`,
        {
          code: "RUN_DELETE_FAILED",
          runId,
          cause: error
        }
      );
    }
  }

  private validateRunData(
    testRun: TestRun,
    repetitions: TestRepetition[],
    results: TestResult[]
  ): void {
    if (
      !testRun ||
      typeof testRun.id !== "string" ||
      testRun.id.trim().length === 0
    ) {
      throw new Error(
        "A valid test run is required."
      );
    }

    if (!Array.isArray(repetitions)) {
      throw new Error(
        "Test repetitions must be an array."
      );
    }

    if (!Array.isArray(results)) {
      throw new Error(
        "Test results must be an array."
      );
    }

    for (const repetition of repetitions) {
      if (
        !repetition ||
        repetition.testRunId !== testRun.id ||
        repetition.testCaseId !== testRun.testCaseId
      ) {
        throw new Error(
          "A repetition does not belong to the supplied test run."
        );
      }
    }

    for (const result of results) {
      if (
        !result ||
        result.testRunId !== testRun.id ||
        result.testCaseId !== testRun.testCaseId
      ) {
        throw new Error(
          "A result does not belong to the supplied test run."
        );
      }
    }
  }

  private validateStoredRecord(
    record: TestRunRecord,
    requestedRunId: string
  ): void {
    if (
      !record ||
      typeof record !== "object" ||
      !record.testRun ||
      record.testRun.id !== requestedRunId ||
      !Array.isArray(record.repetitions) ||
      !Array.isArray(record.results) ||
      !Array.isArray(record.evidence) ||
      typeof record.schemaVersion !== "number"
    ) {
      throw new ResultRepositoryError(
        `Stored test run "${requestedRunId}" has an invalid structure.`,
        {
          code: "INVALID_STORED_RECORD",
          runId: requestedRunId
        }
      );
    }
  }

  private matchesQuery(
    record: TestRunRecord,
    query: ResultQuery,
    after: number | undefined,
    before: number | undefined
  ): boolean {
    if (
      query.testCaseId !== undefined &&
      record.testRun.testCaseId !== query.testCaseId
    ) {
      return false;
    }

    if (
      query.status !== undefined &&
      record.testRun.status !== query.status
    ) {
      return false;
    }

    if (after !== undefined || before !== undefined) {
      const startedAt = this.getRunStartTime(record);

      if (Number.isNaN(startedAt)) {
        return false;
      }

      if (after !== undefined && startedAt < after) {
        return false;
      }

      if (before !== undefined && startedAt > before) {
        return false;
      }
    }

    return true;
  }

  /**
   * Returns the run start time as epoch milliseconds, or NaN when the
   * stored value is missing or not a parseable date. Works whether
   * `startedAt` is typed as a string, Date, or number, and compares
   * instants rather than raw strings (so differing ISO formats and
   * timezone offsets are handled correctly).
   */
  private getRunStartTime(
    record: TestRunRecord
  ): number {
    const value: unknown = record.testRun.startedAt;

    if (value instanceof Date) {
      return value.getTime();
    }

    if (typeof value === "number") {
      return value;
    }

    if (typeof value === "string") {
      return Date.parse(value);
    }

    return Number.NaN;
  }

  private parseQueryDate(
    value: string | undefined,
    field: string
  ): number | undefined {
    if (value === undefined) {
      return undefined;
    }

    const parsed = Date.parse(value);

    if (Number.isNaN(parsed)) {
      throw new Error(
        `Query field "${field}" is not a valid date: "${value}".`
      );
    }

    return parsed;
  }

  private validateRunId(runId: string): void {
    if (
      typeof runId !== "string" ||
      runId.trim().length === 0
    ) {
      throw new Error(
        "A valid test run ID is required."
      );
    }
  }

  private getTimestamp(): string {
    const date = this.clock();

    if (
      !(date instanceof Date) ||
      Number.isNaN(date.getTime())
    ) {
      throw new Error(
        "Result repository clock returned an invalid date."
      );
    }

    return date.toISOString();
  }
}