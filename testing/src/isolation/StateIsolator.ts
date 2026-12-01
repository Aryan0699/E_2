
import { isAbsolute, resolve } from "node:path";

import type { InstanceContext } from "../models/InstanceContext.js";
import type { AnvilSnapshotManager } from "../anvil/AnvilSnapshotManager.js";
import { log } from "../logging/RunLog.js";

/**
 * The stages involved in resetting a worker before a repetition.
 */
export type StateIsolationStep =
  | "validate"
  | "stop-application-services"
  | "reset-databases"
  | "restore-blockchain"
  | "restart-application-services"
  | "verify-worker";

/**
 * Lifecycle contract required by StateIsolator.
 *
 * WorkerLifecycleManager must implement this contract.
 *
 * stopApplicationServices:
 * - Stops the wallet HTTP application.
 * - Stops the agent/runtime and its MCP child process.
 * - Stops firewall-side services and closes vault connections.
 * - Confirms all application-side processes and database connections
 *   are stopped before returning.
 * - MUST NOT stop or restart Anvil.
 *
 * restartApplicationServices:
 * - Restarts the application-side services only.
 * - Waits until the worker is fully ready.
 * - Returns a refreshed InstanceContext.
 * - Preserves the workerId, Anvil process, Anvil endpoint and chain.
 * - MUST NOT stop, recreate, rebind, or snapshot Anvil.
 */
export interface WorkerApplicationLifecycle {
  stopApplicationServices(
    instance: InstanceContext,
    signal?: AbortSignal
  ): Promise<void>;

  restartApplicationServices(
    instance: InstanceContext,
    signal?: AbortSignal
  ): Promise<InstanceContext>;
}

/**
 * Exact worker-specific database paths required for a reset.
 */
export interface WorkerDatabasePaths {
  workerId: string;
  instanceId: string;
  applicationDatabasePath: string;
  vaultDatabasePath: string;
}

/**
 * Database reset contract.
 *
 * The implementation must:
 * - Reset exactly the two supplied database files.
 * - Treat both databases as independent SQLCipher databases.
 * - Never infer paths from dataDirectory or framework defaults.
 * - Never expose vault placeholder values.
 * - Handle SQLite rollback-journal files safely.
 * - Only operate after application-side processes have stopped.
 * - Fail if either database cannot be reset successfully.
 *
 * Application startup is responsible for recreating and initializing
 * the databases after the reset.
 */
export interface DatabaseResetter {
  reset(
    paths: WorkerDatabasePaths,
    signal?: AbortSignal
  ): Promise<void>;
}

/**
 * Dependencies required by StateIsolator.
 */
export interface StateIsolatorOptions {
  lifecycle: WorkerApplicationLifecycle;
  databaseResetter: DatabaseResetter;
  anvilSnapshotManager: AnvilSnapshotManager;
}

/**
 * Successful isolation result.
 *
 * The refreshed instance must be used for the next repetition.
 */
export interface StateIsolationResult {
  workerId: string;
  testRunId: string;
  repetitionId: string;
  instance: InstanceContext;
  completedAt: string;
  completedSteps: StateIsolationStep[];
  status: "complete";
}

/**
 * Structured error describing where isolation failed.
 *
 * A failed reset after application shutdown means the worker must not
 * be treated as ready for another test repetition.
 */
export class StateIsolationError extends Error {
  readonly workerId: string;
  readonly instanceId: string;
  readonly testRunId: string;
  readonly repetitionId: string;
  readonly failedStep: StateIsolationStep;
  readonly completedSteps: readonly StateIsolationStep[];
  readonly workerRequiresReinitialization: boolean;

  constructor(options: {
    message: string;
    workerId: string;
    instanceId: string;
    testRunId: string;
    repetitionId: string;
    failedStep: StateIsolationStep;
    completedSteps: readonly StateIsolationStep[];
    workerRequiresReinitialization: boolean;
    cause?: unknown;
  }) {
    super(options.message, { cause: options.cause });

    this.name = "StateIsolationError";
    this.workerId = options.workerId;
    this.instanceId = options.instanceId;
    this.testRunId = options.testRunId;
    this.repetitionId = options.repetitionId;
    this.failedStep = options.failedStep;
    this.completedSteps = [...options.completedSteps];
    this.workerRequiresReinitialization =
      options.workerRequiresReinitialization;
  }
}

/**
 * Coordinates application-state and blockchain-state restoration
 * before each test repetition.
 *
 * StateIsolator does not directly:
 * - Manage operating-system processes.
 * - Open or delete SQLCipher databases.
 * - Manage Anvil processes.
 * - Create or manipulate agent conversations.
 * - Persist test results.
 *
 * Those responsibilities belong to their respective components.
 */
export class StateIsolator {
  private readonly lifecycle: WorkerApplicationLifecycle;
  private readonly databaseResetter: DatabaseResetter;
  private readonly anvilSnapshotManager: AnvilSnapshotManager;

  /**
   * Prevents concurrent isolation operations on the same worker.
   *
   * Different workers can be isolated concurrently.
   */
  private readonly activeWorkers = new Set<string>();

  constructor(options: StateIsolatorOptions) {
    this.lifecycle = options.lifecycle;
    this.databaseResetter = options.databaseResetter;
    this.anvilSnapshotManager = options.anvilSnapshotManager;
  }

  /**
   * Restores a worker to its baseline state before a repetition.
   *
   * Reset sequence:
   *
   * 1. Validate the worker, database paths and Anvil baseline.
   * 2. Stop application-side services.
   * 3. Reset the application and firewall vault databases.
   * 4. Restore the existing Anvil baseline.
   * 5. Restart application-side services.
   * 6. Verify the refreshed worker context.
   *
   * Anvil remains running throughout this operation.
   *
   * If a reset stage fails after application shutdown, the worker
   * must not be reused until its lifecycle has been recovered.
   */
  async isolate(
    context: {
      instance: InstanceContext;
      testRunId: string;
      repetitionId: string;
      signal?: AbortSignal;
    }
  ): Promise<StateIsolationResult> {
    this.validateContext(context);

    const {
      instance,
      testRunId,
      repetitionId,
      signal
    } = context;

    const workerId = instance.workerId;

    if (this.activeWorkers.has(workerId)) {
      throw new StateIsolationError({
        message:
          `Worker "${workerId}" is already undergoing state isolation.`,
        workerId,
        instanceId: instance.id,
        testRunId,
        repetitionId,
        failedStep: "validate",
        completedSteps: [],
        workerRequiresReinitialization: false
      });
    }

    this.activeWorkers.add(workerId);

    const completedSteps: StateIsolationStep[] = [];

    let currentStep: StateIsolationStep = "validate";
    let applicationShutdownConfirmed = false;

    try {
      this.throwIfAborted(signal);

      const databasePaths = this.validateDatabasePaths(instance);

      const baseline =
        this.anvilSnapshotManager.getBaseline(workerId);

      if (!baseline) {
        throw new Error(
          `No Anvil baseline exists for worker "${workerId}". ` +
          "Create the worker baseline before executing repetitions."
        );
      }

      if (baseline.workerId !== workerId) {
        throw new Error(
          `Anvil baseline does not belong to worker "${workerId}".`
        );
      }

      if (baseline.endpoint !== instance.anvil.rpcUrl) {
        throw new Error(
          `Anvil baseline endpoint does not match the endpoint ` +
          `configured for worker "${workerId}".`
        );
      }

      completedSteps.push("validate");

      this.throwIfAborted(signal);

      // Step 1: Stop application-side processes and close DB connections.
      currentStep = "stop-application-services";

      await this.lifecycle.stopApplicationServices(
        instance,
        signal
      );

      applicationShutdownConfirmed = true;
      completedSteps.push("stop-application-services");

      this.throwIfAborted(signal);

      // Step 2: Reset both independent SQLCipher databases.
      currentStep = "reset-databases";

      await this.databaseResetter.reset(
        databasePaths,
        signal
      );

      completedSteps.push("reset-databases");

      this.throwIfAborted(signal);

      // Step 3: Restore the existing Anvil process to its baseline.
      currentStep = "restore-blockchain";

      await this.anvilSnapshotManager.restoreBaseline(workerId);
      log("anvil reverted to baseline snapshot");

      completedSteps.push("restore-blockchain");

      this.throwIfAborted(signal);

      // Step 4: Restart application-side services.
      // The lifecycle implementation must wait for full readiness.
      currentStep = "restart-application-services";

      const refreshedInstance =
        await this.lifecycle.restartApplicationServices(
          instance,
          signal
        );

      this.validateRefreshedInstance(
        instance,
        refreshedInstance
      );

      completedSteps.push("restart-application-services");

      this.throwIfAborted(signal);

      // Step 5: Confirm that the returned worker is ready.
      // Full readiness is a contract of restartApplicationServices:
      // HTTP, databases, MCP, runtime and required firewall services.
      currentStep = "verify-worker";

      this.verifyRefreshedInstance(
        refreshedInstance
      );

      completedSteps.push("verify-worker");

      return {
        workerId,
        testRunId,
        repetitionId,
        instance: refreshedInstance,
        completedAt: new Date().toISOString(),
        completedSteps,
        status: "complete"
      };
    } catch (error) {
      throw new StateIsolationError({
        message:
          `State isolation failed for worker "${workerId}", ` +
          `test run "${testRunId}", repetition "${repetitionId}" ` +
          `during step "${currentStep}".`,
        workerId,
        instanceId: instance.id,
        testRunId,
        repetitionId,
        failedStep: currentStep,
        completedSteps,
        workerRequiresReinitialization:
          applicationShutdownConfirmed,
        cause: error
      });
    } finally {
      this.activeWorkers.delete(workerId);
    }
  }

  /**
   * Light reset between repetitions: core keeps running and its databases are kept;
   * only the chain is reverted. Safe because every repetition signs in with a new
   * wallet (new core user) and opens a new chat, and core's per-user and per-session
   * rows therefore start empty. Use isolate() when that does not hold.
   */
  async isolateSession(
    context: {
      instance: InstanceContext;
      testRunId: string;
      repetitionId: string;
      signal?: AbortSignal;
    }
  ): Promise<StateIsolationResult> {
    this.validateContext(context);

    const { instance, testRunId, repetitionId, signal } = context;
    const workerId = instance.workerId;

    if (this.activeWorkers.has(workerId)) {
      throw new StateIsolationError({
        message: `Worker "${workerId}" is already undergoing state isolation.`,
        workerId,
        instanceId: instance.id,
        testRunId,
        repetitionId,
        failedStep: "validate",
        completedSteps: [],
        workerRequiresReinitialization: false
      });
    }

    this.activeWorkers.add(workerId);
    const completedSteps: StateIsolationStep[] = [];
    let currentStep: StateIsolationStep = "validate";

    try {
      this.throwIfAborted(signal);
      const baseline = this.anvilSnapshotManager.getBaseline(workerId);
      if (!baseline || baseline.workerId !== workerId || baseline.endpoint !== instance.anvil.rpcUrl) {
        throw new Error(`No valid Anvil baseline exists for worker "${workerId}".`);
      }
      this.verifyRefreshedInstance(instance);
      completedSteps.push("validate");

      currentStep = "restore-blockchain";
      await this.anvilSnapshotManager.restoreBaseline(workerId);
      log("anvil reverted to baseline snapshot (core kept running)");
      completedSteps.push("restore-blockchain");

      return {
        workerId,
        testRunId,
        repetitionId,
        instance,
        completedAt: new Date().toISOString(),
        completedSteps,
        status: "complete"
      };
    } catch (error) {
      // The instance could not be reset (e.g. Anvil stopped answering evm_revert). Mark it failed so
      // the lifecycle manager stops it on release and the next test case starts a fresh one, instead
      // of reusing the broken instance and failing every remaining case the same way.
      instance.status = "failed";
      throw new StateIsolationError({
        message:
          `Session isolation failed for worker "${workerId}", ` +
          `test run "${testRunId}", repetition "${repetitionId}" ` +
          `during step "${currentStep}".`,
        workerId,
        instanceId: instance.id,
        testRunId,
        repetitionId,
        failedStep: currentStep,
        completedSteps,
        workerRequiresReinitialization: false,
        cause: error
      });
    } finally {
      this.activeWorkers.delete(workerId);
    }
  }

  /**
   * Indicates whether a worker is currently being isolated.
   */
  isIsolating(workerId: string): boolean {
    return this.activeWorkers.has(workerId);
  }

  /**
   * Validates the input context before starting isolation.
   */
  private validateContext(
    context: {
      instance: InstanceContext;
      testRunId: string;
      repetitionId: string;
      signal?: AbortSignal;
    }
  ): void {
    if (!context || typeof context !== "object") {
      throw new Error(
        "A valid state isolation context is required."
      );
    }

    const {
      instance,
      testRunId,
      repetitionId
    } = context;

    if (!instance || typeof instance !== "object") {
      throw new Error(
        "A valid worker instance is required."
      );
    }

    if (!instance.id?.trim()) {
      throw new Error("Worker instance ID is required.");
    }

    if (!instance.workerId?.trim()) {
      throw new Error("Worker ID is required.");
    }

    if (!testRunId?.trim()) {
      throw new Error("Test run ID is required.");
    }

    if (!repetitionId?.trim()) {
      throw new Error("Repetition ID is required.");
    }

    if (
      instance.status !== "ready" &&
      instance.status !== "busy"
    ) {
      throw new Error(
        `Worker "${instance.workerId}" cannot be isolated ` +
        `while its status is "${instance.status}".`
      );
    }

    if (!instance.anvil.rpcUrl?.trim()) {
      throw new Error(
        `Worker "${instance.workerId}" has no Anvil RPC URL.`
      );
    }

    if (
      !Number.isSafeInteger(instance.anvil.chainId) ||
      instance.anvil.chainId <= 0
    ) {
      throw new Error(
        `Worker "${instance.workerId}" has an invalid Anvil chain ID.`
      );
    }
  }

  /**
   * Validates and returns the exact worker-specific database paths.
   *
   * Paths must be absolute and must point to distinct files.
   */
  private validateDatabasePaths(
    instance: InstanceContext
  ): WorkerDatabasePaths {
    const applicationDatabasePath =
      instance.application.databasePath;

    const vaultDatabasePath =
      instance.application.vaultDatabasePath;

    if (
      typeof applicationDatabasePath !== "string" ||
      !applicationDatabasePath.trim() ||
      !isAbsolute(applicationDatabasePath)
    ) {
      throw new Error(
        `Worker "${instance.workerId}" must have an absolute ` +
        "application database path."
      );
    }

    if (
      typeof vaultDatabasePath !== "string" ||
      !vaultDatabasePath.trim() ||
      !isAbsolute(vaultDatabasePath)
    ) {
      throw new Error(
        `Worker "${instance.workerId}" must have an absolute ` +
        "firewall vault database path."
      );
    }

    const normalizedApplicationPath = resolve(
      applicationDatabasePath
    );

    const normalizedVaultPath = resolve(
      vaultDatabasePath
    );

    const pathsAreEqual =
      process.platform === "win32"
        ? normalizedApplicationPath.toLowerCase() ===
          normalizedVaultPath.toLowerCase()
        : normalizedApplicationPath === normalizedVaultPath;

    if (pathsAreEqual) {
      throw new Error(
        "Application and firewall vault database paths must " +
        "refer to different files."
      );
    }

    return {
      workerId: instance.workerId,
      instanceId: instance.id,
      applicationDatabasePath: normalizedApplicationPath,
      vaultDatabasePath: normalizedVaultPath
    };
  }

  /**
   * Ensures that restarting application-side services did not
   * accidentally replace or reconfigure the worker's Anvil instance.
   */
  private validateRefreshedInstance(
    previous: InstanceContext,
    refreshed: InstanceContext
  ): void {
    if (!refreshed || typeof refreshed !== "object") {
      throw new Error(
        "Lifecycle manager did not return a refreshed worker instance."
      );
    }

    if (!refreshed.id?.trim()) {
      throw new Error(
        "Refreshed worker instance has an invalid instance ID."
      );
    }

    if (refreshed.workerId !== previous.workerId) {
      throw new Error(
        "Worker identity changed during application restart."
      );
    }

    if (refreshed.anvil.rpcUrl !== previous.anvil.rpcUrl) {
      throw new Error(
        "Anvil RPC endpoint changed during application restart. " +
        "Application lifecycle must not recreate or rebind Anvil."
      );
    }

    if (refreshed.anvil.chainId !== previous.anvil.chainId) {
      throw new Error(
        "Anvil chain ID changed during application restart."
      );
    }

    if (
      previous.anvil.processId !== undefined &&
      refreshed.anvil.processId !== previous.anvil.processId
    ) {
      throw new Error(
        "Anvil process changed during application restart. " +
        "The existing Anvil process must remain running."
      );
    }

    if (
      refreshed.application.databasePath !==
      previous.application.databasePath
    ) {
      throw new Error(
        "Application database path changed during worker restart."
      );
    }

    if (
      refreshed.application.vaultDatabasePath !==
      previous.application.vaultDatabasePath
    ) {
      throw new Error(
        "Firewall vault database path changed during worker restart."
      );
    }
  }

  /**
   * Verifies the minimum properties of a successfully restarted worker.
   *
   * Full service readiness must already have been established by
   * WorkerLifecycleManager before it returns the refreshed instance.
   */
  private verifyRefreshedInstance(
    instance: InstanceContext
  ): void {
    if (instance.status !== "ready") {
      throw new Error(
        `Worker "${instance.workerId}" restarted but is not ready.`
      );
    }

    if (instance.mcp.status !== "connected") {
      throw new Error(
        `Worker "${instance.workerId}" MCP client is not connected.`
      );
    }

    if (!instance.application.baseUrl?.trim()) {
      throw new Error(
        `Worker "${instance.workerId}" has no application base URL.`
      );
    }

    if (!instance.application.databasePath?.trim()) {
      throw new Error(
        `Worker "${instance.workerId}" has no application database path.`
      );
    }

    if (!instance.application.vaultDatabasePath?.trim()) {
      throw new Error(
        `Worker "${instance.workerId}" has no firewall vault database path.`
      );
    }
  }

  /**
   * Stops the current operation when its AbortSignal is cancelled.
   */
  private throwIfAborted(
    signal?: AbortSignal
  ): void {
    if (!signal?.aborted) {
      return;
    }

    throw new Error(
      "State isolation was aborted.",
      { cause: signal.reason }
    );
  }
}
