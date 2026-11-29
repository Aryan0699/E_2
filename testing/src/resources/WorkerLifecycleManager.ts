import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import type { EnvironmentConfig } from "../config/EnvironmentConfig.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { WorkerInstanceProvider } from "../scheduler/InstanceManager.js";

export interface WorkerLifecycleOperations {
  start(
    frameworkConfig: FrameworkConfig,
    environmentConfig: EnvironmentConfig
  ): Promise<InstanceContext>;

  stop(
    instance: InstanceContext
  ): Promise<void>;
}


export interface WorkerLifecycleManagerOptions {
  operations: WorkerLifecycleOperations;
}

export class WorkerLifecycleManager implements WorkerInstanceProvider {
  private readonly operations: WorkerLifecycleOperations;

  constructor(options: WorkerLifecycleManagerOptions) {
    this.operations = options.operations;
  }

    async acquire(input: {
    frameworkConfig: FrameworkConfig;
    environmentConfig: EnvironmentConfig;
  }): Promise<InstanceContext> {
    const instance = await this.operations.start(
      input.frameworkConfig,
      input.environmentConfig
    );

    if (
      !instance.id?.trim() ||
      !instance.workerId?.trim() ||
      instance.status !== "ready"
    ) {
      throw new Error(
        "Worker lifecycle operations returned an invalid or unready instance."
      );
    }

    return instance;
  }

    async release(instance: InstanceContext): Promise<void> {
    if (!instance?.id?.trim()) {
      throw new Error(
        "A valid worker instance is required for release."
      );
    }

    await this.operations.stop(instance);
  }
}


