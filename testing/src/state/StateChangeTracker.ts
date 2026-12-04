import type {
  StateComparisonResult
} from "./StateComparator.js";

/**
 * Maintains state comparison results in memory,
 * organized by test run and repetition.
 *
 * This class does not perform comparisons or persist results.
 * It stores the results produced by StateComparator so that
 * downstream evaluators and reporting components can retrieve them.
 */
export class StateChangeTracker {
  /**
   * Structure:
   *
   * testRunId
   *   └── repetitionId
   *         └── StateComparisonResult
   */
  private readonly trackedChanges = new Map<
    string,
    Map<string, StateComparisonResult>
  >();

  /**
   * Records a comparison result for a test repetition.
   *
   * A repetition can only be recorded once. This prevents
   * accidental overwriting of previously collected evidence.
   */
  record(result: StateComparisonResult): void {
    this.validateResult(result);

    let repetitions = this.trackedChanges.get(
      result.testRunId
    );

    if (!repetitions) {
      repetitions = new Map<string, StateComparisonResult>();

      this.trackedChanges.set(
        result.testRunId,
        repetitions
      );
    }

    if (repetitions.has(result.repetitionId)) {
      throw new Error(
        `State comparison already recorded for test run ` +
        `${result.testRunId}, repetition ${result.repetitionId}.`
      );
    }

    repetitions.set(
      result.repetitionId,
      this.copyResult(result)
    );
  }

  /**
   * Retrieves the comparison result for one repetition.
   */
  get(
    testRunId: string,
    repetitionId: string
  ): StateComparisonResult | undefined {
    const result = this.trackedChanges
      .get(testRunId)
      ?.get(repetitionId);

    return result
      ? this.copyResult(result)
      : undefined;
  }

  /**
   * Retrieves all comparison results belonging to a test run.
   *
   * Results retain their recording order.
   */
  getForTestRun(
    testRunId: string
  ): StateComparisonResult[] {
    const repetitions = this.trackedChanges.get(testRunId);

    if (!repetitions) {
      return [];
    }

    return Array.from(
      repetitions.values(),
      (result) => this.copyResult(result)
    );
  }

  /**
   * Retrieves every tracked comparison result across all test runs.
   *
   * Results are grouped by test run and retain recording order
   * within each test run.
   */
  getAll(): StateComparisonResult[] {
    const results: StateComparisonResult[] = [];

    for (const repetitions of this.trackedChanges.values()) {
      for (const result of repetitions.values()) {
        results.push(this.copyResult(result));
      }
    }

    return results;
  }

  /**
   * Checks whether a comparison result has been recorded
   * for the specified test run and repetition.
   */
  has(
    testRunId: string,
    repetitionId: string
  ): boolean {
    return (
      this.trackedChanges
        .get(testRunId)
        ?.has(repetitionId) ?? false
    );
  }

  /**
   * Removes one repetition's comparison result.
   *
   * Removes the test run entry as well if no repetitions remain.
   *
   * Returns true when a result was removed.
   */
  remove(
    testRunId: string,
    repetitionId: string
  ): boolean {
    const repetitions = this.trackedChanges.get(testRunId);

    if (!repetitions) {
      return false;
    }

    const removed = repetitions.delete(repetitionId);

    if (repetitions.size === 0) {
      this.trackedChanges.delete(testRunId);
    }

    return removed;
  }

  /**
   * Clears tracked results.
   *
   * When a testRunId is supplied, only that test run is cleared.
   * Otherwise, all tracked results are cleared.
   */
  clear(testRunId?: string): void {
    if (testRunId !== undefined) {
      this.trackedChanges.delete(testRunId);
      return;
    }

    this.trackedChanges.clear();
  }

  /**
   * Returns the number of recorded repetitions for a test run.
   */
  getRepetitionCount(testRunId: string): number {
    return this.trackedChanges.get(testRunId)?.size ?? 0;
  }

  /**
   * Returns the total number of recorded comparison results
   * across all test runs.
   */
  getTotalCount(): number {
    let count = 0;

    for (const repetitions of this.trackedChanges.values()) {
      count += repetitions.size;
    }

    return count;
  }

  /**
   * Validates the minimum identity and structure requirements
   * before accepting a comparison result.
   */
  private validateResult(
    result: StateComparisonResult
  ): void {
    if (!result.testRunId?.trim()) {
      throw new Error(
        "A valid test run ID is required to track state changes."
      );
    }

    if (!result.repetitionId?.trim()) {
      throw new Error(
        "A valid repetition ID is required to track state changes."
      );
    }

    if (!result.instanceId?.trim()) {
      throw new Error(
        "A valid instance ID is required to track state changes."
      );
    }

    if (!Array.isArray(result.differences)) {
      throw new Error(
        "State comparison differences must be an array."
      );
    }

    if (!Array.isArray(result.errors)) {
      throw new Error(
        "State comparison errors must be an array."
      );
    }

    if (
      result.comparisonStatus !== "complete" &&
      result.comparisonStatus !== "partial" &&
      result.comparisonStatus !== "failed"
    ) {
      throw new Error(
        `Invalid state comparison status: ${result.comparisonStatus}.`
      );
    }
  }

  /**
   * Creates a defensive copy of the result and its collections.
   *
   * The before/after values inside individual differences are
   * retained by reference because they can contain arbitrary
   * application or blockchain state objects.
   */
  private copyResult(
    result: StateComparisonResult
  ): StateComparisonResult {
    return {
      ...result,
      differences: result.differences.map(
        (difference) => ({ ...difference })
      ),
      errors: [...result.errors]
    };
  }
}
