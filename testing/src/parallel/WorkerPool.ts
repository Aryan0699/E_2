import {
  ConcurrencyController
} from "./ConcurrencyController.js";

export interface WorkerPoolOptions {
  maxWorkers?: number;
  workerIdPrefix?: string;
  concurrencyController?: ConcurrencyController;
}

export interface WorkerTask<T> {
  id: string;
  payload: T;
}

export type WorkerTaskStatus =
  | "completed"
  | "failed"
  | "cancelled";

export interface WorkerTaskResult<T> {
  taskId: string;
  workerId: string;
  status: WorkerTaskStatus;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  value?: T;
  error?: {
    name: string;
    message: string;
  };
}

export interface WorkerPoolExecutionSummary<T> {
  totalTasks: number;
  completed: number;
  failed: number;
  cancelled: number;
  workerCount: number;
  results: WorkerTaskResult<T>[];
  startedAt: string;
  completedAt: string;
  durationMs: number;
}

export type WorkerTaskHandler<TPayload, TResult> = (
  payload: TPayload,
  workerId: string,
  signal?: AbortSignal
) => Promise<TResult>;

export class WorkerPoolError extends Error {
  readonly code: string;

  constructor(
    message: string,
    code: string
  ) {
    super(message);
    this.name = "WorkerPoolError";
    this.code = code;
  }
}

export class WorkerPool {
  private readonly maxWorkers: number;
  private readonly workerIdPrefix: string;
  private readonly concurrencyController: ConcurrencyController;
  private readonly clock: () => Date;

  private running = false;

  constructor(options: WorkerPoolOptions = {}) {
    this.maxWorkers = options.maxWorkers ?? 4;

    if (
      !Number.isSafeInteger(this.maxWorkers) ||
      this.maxWorkers < 1 ||
      this.maxWorkers > 4
    ) {
      throw new Error(
        "Worker pool size must be between 1 and 4."
      );
    }

    this.workerIdPrefix =
      options.workerIdPrefix ?? "worker";

    if (
      typeof this.workerIdPrefix !== "string" ||
      this.workerIdPrefix.trim().length === 0
    ) {
      throw new Error(
        "Worker ID prefix must be a non-empty string."
      );
    }

    this.concurrencyController =
      options.concurrencyController ??
      new ConcurrencyController({
        maxConcurrent: this.maxWorkers
      });

    this.clock = () => new Date();
  }

  async execute<TPayload, TResult>(
    tasks: readonly WorkerTask<TPayload>[],
    handler: WorkerTaskHandler<TPayload, TResult>,
    signal?: AbortSignal
  ): Promise<WorkerPoolExecutionSummary<TResult>> {
    if (this.running) {
      throw new WorkerPoolError(
        "This worker pool is already executing a task batch.",
        "POOL_ALREADY_RUNNING"
      );
    }

    if (!Array.isArray(tasks)) {
      throw new Error(
        "Worker tasks must be supplied as an array."
      );
    }

    if (typeof handler !== "function") {
      throw new Error(
        "A worker task handler is required."
      );
    }

    this.validateTasks(tasks);

    if (signal?.aborted) {
      throw this.createAbortError();
    }

    this.running = true;

    // Everything after this point is inside try/finally so that
    // `running` is always reset, even if something throws
    // (e.g. an invalid clock value).
    try {
      const batchStartedAt = this.getTimestamp();
      const batchStartTime = Date.parse(batchStartedAt);

      const results: Array<
        WorkerTaskResult<TResult> | undefined
      > = new Array(tasks.length);

      let nextTaskIndex = 0;

      const workerCount = Math.min(
        this.maxWorkers,
        tasks.length
      );

      const workerPromises = Array.from(
        { length: workerCount },
        (_, workerIndex) =>
          this.runWorker(
            workerIndex,
            tasks,
            handler,
            results,
            () => {
              const index = nextTaskIndex;
              nextTaskIndex += 1;
              return index;
            },
            signal
          )
      );

      // Wait for ALL workers to stop before releasing the pool.
      // Promise.all would reject early while other workers were
      // still running, letting a new batch start prematurely.
      const settled = await Promise.allSettled(workerPromises);

      const rejected = settled.find(
        (outcome): outcome is PromiseRejectedResult =>
          outcome.status === "rejected"
      );

      if (rejected) {
        throw rejected.reason;
      }

      const completedAt = this.getTimestamp();

      const finalizedResults: WorkerTaskResult<TResult>[] =
        results.map((result, index) => {
          if (result !== undefined) {
            return result;
          }

          const timestamp = this.getTimestamp();

          return {
            taskId: tasks[index]?.id ?? "",
            workerId: "",
            status: "cancelled" as const,
            startedAt: timestamp,
            completedAt: timestamp,
            durationMs: 0
          };
        });

      const completed = finalizedResults.filter(
        (result) => result.status === "completed"
      ).length;

      const failed = finalizedResults.filter(
        (result) => result.status === "failed"
      ).length;

      const cancelled = finalizedResults.filter(
        (result) => result.status === "cancelled"
      ).length;

      return {
        totalTasks: tasks.length,
        completed,
        failed,
        cancelled,
        workerCount,
        results: finalizedResults,
        startedAt: batchStartedAt,
        completedAt,
        durationMs: Math.max(
          0,
          Date.parse(completedAt) - batchStartTime
        )
      };
    } finally {
      this.running = false;
    }
  }

  getMaxWorkers(): number {
    return this.maxWorkers;
  }

  isRunning(): boolean {
    return this.running;
  }

  private async runWorker<TPayload, TResult>(
    workerIndex: number,
    tasks: readonly WorkerTask<TPayload>[],
    handler: WorkerTaskHandler<TPayload, TResult>,
    results: Array<
      WorkerTaskResult<TResult> | undefined
    >,
    getNextTaskIndex: () => number,
    signal?: AbortSignal
  ): Promise<void> {
    const workerId =
      `${this.workerIdPrefix}-${workerIndex + 1}`;

    while (true) {
      if (signal?.aborted) {
        return;
      }

      const taskIndex = getNextTaskIndex();

      if (taskIndex >= tasks.length) {
        return;
      }

      const task = tasks[taskIndex];

      if (task === undefined) {
        return;
      }

      if (signal?.aborted) {
        return;
      }

      const startedAt = this.getTimestamp();
      const startTime = Date.parse(startedAt);

      try {
        const value = await this.concurrencyController.run(
          () => handler(
            task.payload,
            workerId,
            signal
          ),
          signal
        );

        const completedAt = this.getTimestamp();

        results[taskIndex] = {
          taskId: task.id,
          workerId,
          status: "completed",
          startedAt,
          completedAt,
          durationMs: Math.max(
            0,
            Date.parse(completedAt) - startTime
          ),
          value
        };
      } catch (error) {
        const completedAt = this.getTimestamp();

        const cancelled =
          signal?.aborted === true ||
          this.isAbortError(error);

        results[taskIndex] = {
          taskId: task.id,
          workerId,
          status: cancelled ? "cancelled" : "failed",
          startedAt,
          completedAt,
          durationMs: Math.max(
            0,
            Date.parse(completedAt) - startTime
          ),
          error: {
            name:
              error instanceof Error
                ? error.name
                : "UnknownError",
            message:
              error instanceof Error
                ? error.message
                : String(error)
          }
        };

        if (signal?.aborted) {
          return;
        }
      }
    }
  }

  private validateTasks<T>(
    tasks: readonly WorkerTask<T>[]
  ): void {
    const taskIds = new Set<string>();

    for (const task of tasks) {
      if (
        !task ||
        typeof task.id !== "string" ||
        task.id.trim().length === 0
      ) {
        throw new Error(
          "Every worker task must have a valid ID."
        );
      }

      if (taskIds.has(task.id)) {
        throw new Error(
          `Duplicate worker task ID "${task.id}".`
        );
      }

      taskIds.add(task.id);
    }
  }

  private isAbortError(error: unknown): boolean {
    return (
      error instanceof Error &&
      error.name === "AbortError"
    );
  }

  private createAbortError(): Error {
    const error = new Error(
      "Worker pool execution was cancelled."
    );

    error.name = "AbortError";

    return error;
  }

  private getTimestamp(): string {
    const date = this.clock();

    if (
      !(date instanceof Date) ||
      Number.isNaN(date.getTime())
    ) {
      throw new Error(
        "Worker pool clock returned an invalid date."
      );
    }

    return date.toISOString();
  }
}