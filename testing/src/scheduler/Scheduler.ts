import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import type { EnvironmentConfig } from "../config/EnvironmentConfig.js";
import type { TestCase } from "../models/TestCase.js";
import type { TestRun } from "../models/Testrun.js";
import type { TestExecutor } from "../engine/TestExecutor.js";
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
  frameworkConfig.maxWorkers <= 0
) {
  throw new Error(
    "Maximum workers must be a positive integer."
  );
}


  const workerCount = Math.min(
  frameworkConfig.maxWorkers,
  testCases.length
);

const results: TestRun[] = new Array(testCases.length);
let nextIndex = 0;

const workers = Array.from(
  { length: workerCount },
  async () => {
    while (true) {
      const index = nextIndex++;

      if (index >= testCases.length) {
        return;
      }

      const testRun = testRuns[index];

      if (!testRun) {
        throw new Error(
          `Missing test run for test case at index ${index}.`
        );
      }

      results[index] = await this.dispatcher.execute({
        testCase: testCases[index]!,
        testRun,
        testExecutor,
        frameworkConfig,
        environmentConfig
      });
    }
  }
);

await Promise.all(workers);

return results;
}
}