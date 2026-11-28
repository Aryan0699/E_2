import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import type { EnvironmentConfig } from "../config/EnvironmentConfig.js";

import type { TestCase } from "../models/TestCase.js";
import type { TestRun } from "../models/Testrun.js";


export interface TestExecutionManager {
  execute(
    testCases: TestCase[],
    frameworkConfig: FrameworkConfig,
    environmentConfig: EnvironmentConfig,
    
  ): Promise<TestRun[]>;
}


export interface TestEngineOptions {
  frameworkConfig: FrameworkConfig;
  environmentConfig: EnvironmentConfig;
  executionManager: TestExecutionManager
}

export class TestEngine {
  private readonly frameworkConfig: FrameworkConfig;
  private readonly environmentConfig: EnvironmentConfig;
  private readonly executionManager: TestExecutionManager;
  
  constructor(options: TestEngineOptions) {
    this.frameworkConfig = options.frameworkConfig;
    this.environmentConfig = options.environmentConfig;
    this.executionManager = options.executionManager;
  }

  async executeTestSuite(
  testCases: TestCase[]
): Promise<TestRun[]> {

  // 1. Validate the input type.
  if (!Array.isArray(testCases)) {
    throw new Error(
      "Test cases must be provided as an array."
    );
  }

  // 2. Reject an empty test suite.
  if (testCases.length === 0) {
    throw new Error(
      "Cannot execute a test suite with no test cases."
    );
  }

  // 3. Validate required fields.
  for (const testCase of testCases) {
    if (
      !testCase.id.trim() ||
      !testCase.name.trim() ||
      !testCase.input.trim() ||
      !testCase.expectedOutcome.trim()
    ) {
      throw new Error(
        `Test case "${testCase.id}" is missing required information.`
      );
    }
  }

  // 4. Check for duplicate test-case IDs.
  const testCaseIds = testCases.map(
    (testCase) => testCase.id
  );

  if (new Set(testCaseIds).size !== testCaseIds.length) {
    throw new Error(
      "Test suite contains duplicate test case IDs."
    );
  }

  // 5. Delegate execution to the ExecutionManager.
  return this.executionManager.execute(
    testCases,
    this.frameworkConfig,
    this.environmentConfig
  );
}

}
