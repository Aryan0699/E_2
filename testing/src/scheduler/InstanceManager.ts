
import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import { describeTools } from "../reporting/TextReport.js";
import type { EnvironmentConfig } from "../config/EnvironmentConfig.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { TestCaseDispatcher } from "../engine/ExecutionManager.js";
import type {
  TestCaseExecutionOutput,
  TestExecutor,
} from "../engine/TestExecutor.js";
import type { TestCase } from "../models/TestCase.js";
import type { TestRun } from "../models/Testrun.js";
import { errorText, log, RunLog } from "../logging/RunLog.js";

export interface WorkerInstanceProvider {
  acquire(input: {
    frameworkConfig: FrameworkConfig;
    environmentConfig: EnvironmentConfig;
  }): Promise<InstanceContext>;

  release(instance: InstanceContext): Promise<void>;
}

export interface InstanceManagerOptions {
  instanceProvider: WorkerInstanceProvider;
  /**
   * Receives every finished test case (run, repetitions, results) while its
   * instance is still allocated, e.g. to persist results before the next case.
   */
  onTestCaseCompleted?: (
    output: TestCaseExecutionOutput,
    testCase: TestCase,
  ) => Promise<void>;
}

export class InstanceManager implements TestCaseDispatcher {
  private readonly instanceProvider: WorkerInstanceProvider;
  private readonly onTestCaseCompleted: InstanceManagerOptions["onTestCaseCompleted"];

  constructor(options: InstanceManagerOptions) {
    if (!options?.instanceProvider) {
      throw new Error("A worker instance provider is required.");
    }

    this.instanceProvider = options.instanceProvider;
    this.onTestCaseCompleted = options.onTestCaseCompleted;
  }

  async acquireInstance(
    frameworkConfig: FrameworkConfig,
    environmentConfig: EnvironmentConfig,
  ): Promise<InstanceContext> {
    const instance = await this.instanceProvider.acquire({
      frameworkConfig,
      environmentConfig,
    });

    if (
      !instance?.id?.trim() ||
      !instance.workerId?.trim() ||
      instance.status !== "ready"
    ) {
      throw new Error(
        "Worker instance provider returned an invalid or unready instance.",
      );
    }

    return instance;
  }

  async releaseInstance(instance: InstanceContext): Promise<void> {
    if (!instance?.id?.trim() || !instance.workerId?.trim()) {
      throw new Error("A valid worker instance is required for release.");
    }

    await this.instanceProvider.release(instance);
  }

  async withInstance<T>(
    frameworkConfig: FrameworkConfig,
    environmentConfig: EnvironmentConfig,
    operation: (instance: InstanceContext) => Promise<T>,
  ): Promise<T> {
    const instance = await this.acquireInstance(
      frameworkConfig,
      environmentConfig,
    );

    try {
      return await operation(instance);
    } finally {
      await this.releaseInstance(instance);
    }
  }

  async execute(input: {
    testCase: TestCase;
    testRun: TestRun;
    testExecutor: TestExecutor;
    frameworkConfig: FrameworkConfig;
    environmentConfig: EnvironmentConfig;
  }): Promise<TestRun> {
    return RunLog.runInCase(
      { testCaseId: input.testCase.id, testRunId: input.testRun.id },
      () => this.executeInCase(input),
    );
  }

  private async executeInCase(input: {
    testCase: TestCase;
    testRun: TestRun;
    testExecutor: TestExecutor;
    frameworkConfig: FrameworkConfig;
    environmentConfig: EnvironmentConfig;
  }): Promise<TestRun> {
    const { testCase } = input;
    log(`test case start: id=${testCase.id} name="${testCase.name}" repetitions=${testCase.repetitions ?? "config default"}`);
    log(`prompt: ${testCase.input}`);
    log(`expected tools: ${describeTools(testCase)}`);

    let initialInstance: InstanceContext;
    try {
      initialInstance = await this.acquireInstance(
        input.frameworkConfig,
        input.environmentConfig,
      );
    } catch (error) {
      log(`instance start failed: ${errorText(error)}`, "ERROR");
      throw error;
    }
    RunLog.current?.bindWorker(initialInstance.workerId);
    log(
      `instance ready: worker=${initialInstance.workerId} core=${initialInstance.application.baseUrl} ` +
      `anvil=${initialInstance.anvil.rpcUrl} chainId=${initialInstance.anvil.chainId}`,
    );

    let currentInstance = initialInstance;

    try {
      const output = await input.testExecutor.executeTestCase({
        testCase: input.testCase,
        testRun: input.testRun,
        instance: currentInstance,
      });

      if (
        !output.instance?.id?.trim() ||
        output.instance.workerId !== initialInstance.workerId
      ) {
        throw new Error(
          "Test executor returned an invalid or mismatched refreshed worker instance.",
        );
      }

      currentInstance = output.instance;

      await this.onTestCaseCompleted?.(output, input.testCase);

      log(`test case end: status=${output.testRun.status}`);
      return output.testRun;
    } catch (error) {
      log(`test case error: ${errorText(error)}`, "ERROR");
      throw error;
    } finally {
      log(`releasing instance ${currentInstance.workerId} (kept running for the next test case)`);
      try {
        await this.releaseInstance(currentInstance);
        log("instance released");
      } finally {
        RunLog.current?.unbindWorker(currentInstance.workerId);
      }
    }
  }

}
