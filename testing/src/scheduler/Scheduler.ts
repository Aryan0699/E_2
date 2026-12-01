import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import type { EnvironmentConfig } from "../config/EnvironmentConfig.js";
import type { TestCase } from "../models/TestCase.js";
import type { TestRun } from "../models/Testrun.js";
import type { TestExecutor } from "../engine/TestExecutor.js";
import { WorkerPool, type WorkerTask } from "../parallel/WorkerPool.js";
import type {
  TestCaseDispatcher,
  TestSuiteScheduler
} from "../engine/ExecutionManager.js";


export interface SchedulerOptions {
  dispatcher: TestCaseDispatcher;
}


export class Scheduler implements TestSuiteScheduler {
  private readonly dispatcher: TestCaseDispatcher;

  constructor(options: SchedulerOptions) {
    this.dispatcher = options.dispatcher;
  }
  async schedule(
  testCases: TestCase[],
  testRuns: TestRun[],
  testExecutor: TestExecutor,
  frameworkConfig: FrameworkConfig,
  environmentConfig: EnvironmentConfig
): Promise<TestRun[]> {
  if (testCases.length !== testRuns.length) {
    throw new Error(
      "The number of test cases must match the number of test runs."
    );
  }
   
  if (
  !Number.isInteger(frameworkConfig.maxWorkers) ||
  frameworkConfig.maxWorkers < 1 ||
  frameworkConfig.maxWorkers > 4
) {
  throw new Error(
    "Maximum workers must be an integer between 1 and 4."
  );
}


  // Parallel execution belongs to WorkerPool/ConcurrencyController (hard limit 4).
  // Each task is one whole test case; its repetitions run sequentially inside it.
  const pool = new WorkerPool({
    maxWorkers: Math.min(frameworkConfig.maxWorkers, testCases.length),
    workerIdPrefix: "scheduler",
  });

  const tasks: WorkerTask<number>[] = testCases.map((testCase, index) => ({
    id: testCase.id,
    payload: index,
  }));

  const summary = await pool.execute(tasks, async (index) => {
    const testCase = testCases[index];
    const testRun = testRuns[index];

    if (!testCase || !testRun) {
      throw new Error(`Missing test case or test run at index ${index}.`);
    }

    return this.dispatcher.execute({
      testCase,
      testRun,
      testExecutor,
      frameworkConfig,
      environmentConfig
    });
  });

  // One failing test case must not discard the others: record it and continue.
  return summary.results.map((result, index) => {
    const testRun = testRuns[index]!;

    if (result.status === "completed" && result.value) {
      return result.value;
    }

    if (testRun.status === "pending" || testRun.status === "running") {
      testRun.status = result.status === "cancelled" ? "cancelled" : "failed";
      testRun.completedAt = result.completedAt;
    }

    if (result.error) {
      console.error(
        `[scheduler] test case "${result.taskId}" did not complete: ${result.error.message}`
      );
    }

    return testRun;
  });
}
}