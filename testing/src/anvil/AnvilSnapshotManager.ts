import { randomUUID } from "node:crypto";

import type { AnvilManager, AnvilInstance } from "./AnvilManager.js";

export interface AnvilSnapshotRecord {
  id: string;
  workerId: string;
  anvilInstanceId: string;
  endpoint: string;
  snapshotId: string;
  createdAt: string;
}

export interface AnvilSnapshotManagerOptions {
  anvilManager: AnvilManager;
  requestTimeoutMs?: number;
}

export class AnvilSnapshotManager {
  private readonly anvilManager: AnvilManager;
  private readonly requestTimeoutMs: number;

  private readonly baselines = new Map<
    string,
    AnvilSnapshotRecord
  >();

  constructor(options: AnvilSnapshotManagerOptions) {
    this.anvilManager = options.anvilManager;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;

    if (
      !Number.isFinite(this.requestTimeoutMs) ||
      this.requestTimeoutMs <= 0
    ) {
      throw new Error(
        "Anvil snapshot request timeout must be a positive number."
      );
    }
  }

    async createBaseline(
    workerId: string
  ): Promise<AnvilSnapshotRecord> {
    if (!workerId.trim()) {
      throw new Error("Worker ID is required to create an Anvil baseline.");
    }

    if (this.baselines.has(workerId)) {
      throw new Error(
        `An Anvil baseline already exists for worker "${workerId}".`
      );
    }

    const instance = this.anvilManager.getInstance(workerId);

    if (!instance || instance.status !== "ready") {
      throw new Error(
        `Anvil instance for worker "${workerId}" is not ready.`
      );
    }

    const snapshotId = await this.takeSnapshot(instance);

    const record: AnvilSnapshotRecord = {
      id: randomUUID(),
      workerId,
      anvilInstanceId: instance.id,
      endpoint: instance.endpoint,
      snapshotId,
      createdAt: new Date().toISOString()
    };

    this.baselines.set(workerId, record);

    return record;
  }

  /** Forgets a worker's baseline so the slot can be reused by another test case. */
  releaseBaseline(workerId: string): void {
    this.baselines.delete(workerId);
  }

  getBaseline(
    workerId: string
  ): AnvilSnapshotRecord | undefined {
    return this.baselines.get(workerId);
  }

    async restoreBaseline(workerId: string): Promise<void> {
    const baseline = this.baselines.get(workerId);

    if (!baseline) {
      throw new Error(
        `No Anvil baseline exists for worker "${workerId}".`
      );
    }

    const instance = this.anvilManager.getInstance(workerId);

    if (!instance || instance.status !== "ready") {
      throw new Error(
        `Anvil instance for worker "${workerId}" is not ready.`
      );
    }

    if (
      instance.id !== baseline.anvilInstanceId ||
      instance.endpoint !== baseline.endpoint
    ) {
      this.baselines.delete(workerId);

      throw new Error(
        `Anvil instance for worker "${workerId}" has changed. ` +
        "The existing baseline is no longer valid."
      );
    }

    const reverted = await this.sendRpc<boolean>(
      instance,
      "evm_revert",
      [baseline.snapshotId]
    );

    if (reverted !== true) {
      this.baselines.delete(workerId);

      throw new Error(
        `Anvil failed to restore the baseline for worker "${workerId}".`
      );
    }

    try {
      const newSnapshotId = await this.takeSnapshot(instance);

      this.baselines.set(workerId, {
        ...baseline,
        id: randomUUID(),
        snapshotId: newSnapshotId,
        createdAt: new Date().toISOString()
      });
    } catch (error) {
      this.baselines.delete(workerId);

      throw new Error(
        `Baseline was restored for worker "${workerId}", ` +
        "but creating its replacement snapshot failed.",
        { cause: error }
      );
    }
  }
    private async takeSnapshot(
    instance: AnvilInstance
  ): Promise<string> {
    const snapshotId = await this.sendRpc<string>(
      instance,
      "evm_snapshot",
      []
    );

    if (
      typeof snapshotId !== "string" ||
      snapshotId.trim().length === 0
    ) {
      throw new Error(
        `Anvil returned an invalid snapshot ID for worker "${instance.workerId}".`
      );
    }

    return snapshotId;
  }

    private async sendRpc<T>(
    instance: AnvilInstance,
    method: string,
    params: unknown[]
  ): Promise<T> {
    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      this.requestTimeoutMs
    );

    try {
      const response = await fetch(instance.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: randomUUID(),
          method,
          params
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(
          `Anvil RPC HTTP request failed with status ${response.status}.`
        );
      }

      const payload: unknown = await response.json();

        if (
        typeof payload !== "object" ||
        payload === null ||
        (!("result" in payload) && !("error" in payload))
      ) {
        throw new Error("Anvil returned an invalid JSON-RPC response.");
      }

      const rpcResponse = payload as {
        result?: T;
        error?: {
          code?: number;
          message?: string;
        } | null;
      };

      if (rpcResponse.error) {
        throw new Error(
          `Anvil RPC error (${rpcResponse.error.code ?? "unknown"}): ` +
          `${rpcResponse.error.message ?? "Unknown RPC error"}`
        );
      }

      if (!("result" in rpcResponse)) {
        throw new Error(
          `Anvil RPC method "${method}" returned no result.`
        );
      }

      return rpcResponse.result as T;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "AbortError"
      ) {
        throw new Error(
          `Anvil RPC method "${method}" timed out after ` +
          `${this.requestTimeoutMs}ms.`,
          { cause: error }
        );
      }

      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}