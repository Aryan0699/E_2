
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";

import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import type { EnvironmentConfig } from "../config/EnvironmentConfig.js";

import type { ProcessManager } from "../resources/ProcessManager.js";
import type { ProcessStartOptions } from "../resources/ProcessManager.js";

import type {
  PortManager,
  PortReservation
} from "../resources/PortManager.js";

import type { ResourceCleanupManager } from "../resources/ResourceCleanupManager.js";

export interface AnvilInstance {
  id: string;
  workerId: string;
  process: ChildProcess;
  port: number;
  endpoint: string;
  status: "starting" | "ready" | "stopping" | "stopped" | "failed";
  cleanupOwnerId: string;
}

export interface AnvilStartInput {
  workerId: string;
  frameworkConfig: FrameworkConfig;
  environmentConfig: EnvironmentConfig;
}

export interface AnvilManagerOptions {
  processManager: ProcessManager;
  portManager: PortManager;
  cleanupManager: ResourceCleanupManager;
}

export class AnvilManager {
  private readonly processManager: ProcessManager;
  private readonly portManager: PortManager;
  private readonly cleanupManager: ResourceCleanupManager;

  private readonly instances = new Map<string, AnvilInstance>();
  private readonly nextPortCandidates = new Map<number, number>();

  constructor(options: AnvilManagerOptions) {
    this.processManager = options.processManager;
    this.portManager = options.portManager;
    this.cleanupManager = options.cleanupManager;
  }

  async start(input: AnvilStartInput): Promise<AnvilInstance> {
    if (!input.workerId.trim()) {
      throw new Error("A valid worker ID is required to start Anvil.");
    }

    const existingInstance = this.instances.get(input.workerId);

    if (existingInstance && existingInstance.status !== "stopped") {
      throw new Error(
        `Anvil is already registered for worker "${input.workerId}".`
      );
    }

    const maxAttempts =
      input.frameworkConfig.anvilPortBindRetries + 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const cleanupOwnerId =
        `${input.workerId}:anvil:${randomUUID()}`;

      const reservation = await this.allocatePort(input);
      let stderrOutput = "";

      try {
        this.cleanupManager.register(cleanupOwnerId, {
          resourceId: `anvil-port-${input.workerId}`,
          resourceType: "anvil-port",
          cleanup: () => this.portManager.release(reservation)
        });

        await this.portManager.release(reservation);

        const child = await this.processManager.start(
          this.buildStartOptions(input, reservation)
        );

        child.stdout?.on("data", () => {
          // Drain stdout to prevent the child process from blocking.
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          stderrOutput = (
            stderrOutput + chunk.toString()
          ).slice(-8192);
        });

        this.cleanupManager.register(cleanupOwnerId, {
          resourceId: `anvil-process-${input.workerId}`,
          resourceType: "anvil-process",
          cleanup: () =>
            this.processManager.stop(
              child,
              input.frameworkConfig.anvilShutdownTimeoutMs
            )
        });

        const endpoint = `http://127.0.0.1:${reservation.port}`;

        const instance: AnvilInstance = {
          id: randomUUID(),
          workerId: input.workerId,
          process: child,
          port: reservation.port,
          endpoint,
          status: "starting",
          cleanupOwnerId
        };

        this.instances.set(input.workerId, instance);

        child.once("exit", () => {
          if (
            instance.status !== "stopping" &&
            instance.status !== "stopped"
          ) {
            instance.status = "failed";
          }
        });

        await this.waitUntilReady(
          child,
          endpoint,
          input.frameworkConfig.anvilStartupTimeoutMs,
          input.environmentConfig.chainId,
          () => stderrOutput
        );

        instance.status = "ready";

        return instance;
      } catch (error) {
        const cleanupResult =
          await this.cleanupManager.cleanup(cleanupOwnerId);

        const currentInstance = this.instances.get(input.workerId);

        if (currentInstance?.cleanupOwnerId === cleanupOwnerId) {
          this.instances.delete(input.workerId);
        }

        if (cleanupResult.failures.length > 0) {
          throw new Error(
            `Anvil startup failed and cleanup also failed: ${
              cleanupResult.failures
                .map((failure) => failure.error)
                .join("; ")
            }`,
            { cause: error }
          );
        }

        const errorMessage =
          error instanceof Error ? error.message : String(error);

        if (
          this.isPortBindingError(`${errorMessage}\n${stderrOutput}`) &&
          attempt < maxAttempts
        ) {
          continue;
        }

        throw new Error(
          `Failed to start Anvil for worker "${input.workerId}" on attempt ${attempt}/${maxAttempts}: ${errorMessage}`,
          { cause: error }
        );
      }
    }

    throw new Error(
      `Anvil could not start for worker "${input.workerId}".`
    );
  }

  getInstance(workerId: string): AnvilInstance {
    const instance = this.instances.get(workerId);

    if (!instance) {
      throw new Error(
        `No Anvil instance found for worker "${workerId}".`
      );
    }

    return instance;
  }

  async stop(workerId: string): Promise<void> {
    const instance = this.instances.get(workerId);

    if (!instance || instance.status === "stopped") {
      return;
    }

    instance.status = "stopping";

    const cleanupResult =
      await this.cleanupManager.cleanup(instance.cleanupOwnerId);

    if (cleanupResult.failures.length > 0) {
      instance.status = "failed";

      throw new Error(
        `Failed to stop Anvil for worker "${workerId}": ${
          cleanupResult.failures
            .map((failure) => failure.error)
            .join("; ")
        }`
      );
    }

    instance.status = "stopped";
  }

  private isPortBindingError(error: string): boolean {
    return /address already in use|EADDRINUSE|failed to bind|could not bind|only one usage of each socket address/i.test(
      error
    );
  }

  private async allocatePort(
    input: AnvilStartInput
  ): Promise<PortReservation> {
    const basePort = input.frameworkConfig.anvilPort;

    let candidatePort =
      this.nextPortCandidates.get(basePort) ?? basePort;

    while (candidatePort <= 65535) {
      this.nextPortCandidates.set(basePort, candidatePort + 1);

      try {
        return await this.portManager.allocate({
          ownerId: input.workerId,
          resourceName: "anvil",
          preferredPort: candidatePort,
          host: input.environmentConfig.anvilHost
        });
      } catch (error) {
        const code =
          error instanceof Error && "code" in error
            ? error.code
            : undefined;

        if (code !== "EADDRINUSE") {
          throw error;
        }

        candidatePort++;
      }
    }

    return this.portManager.allocate({
      ownerId: input.workerId,
      resourceName: "anvil",
      host: input.environmentConfig.anvilHost
    });
  }

  private buildStartOptions(
    input: AnvilStartInput,
    reservation: PortReservation
  ): ProcessStartOptions {
    return {
      command: input.environmentConfig.anvilExecutablePath ?? "anvil",
      args: [
        "--host",
        input.environmentConfig.anvilHost,
        "--port",
        String(reservation.port),
        "--chain-id",
        String(input.environmentConfig.chainId),
        "--balance",
        input.environmentConfig.initialBalanceEth,
        ...(input.environmentConfig.anvilForkUrl !== undefined
          ? ["--fork-url", input.environmentConfig.anvilForkUrl.trim()]
          : []),
        ...(input.environmentConfig.anvilForkBlockNumber !== undefined
          ? ["--fork-block-number", String(input.environmentConfig.anvilForkBlockNumber)]
          : [])
      ],
      stdio: ["ignore", "pipe", "pipe"]
    };
  }

  private async waitUntilReady(
    child: ChildProcess,
    endpoint: string,
    timeoutMs: number,
    expectedChainId: number,
    getStderr: () => string
  ): Promise<void> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `Anvil process exited before becoming ready. Exit code: ${child.exitCode}, signal: ${child.signalCode}. Stderr: ${getStderr() || "No stderr output captured."}`
        );
      }

      let response: Response;

      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "eth_chainId",
            params: [],
            id: 1
          }),
          signal: AbortSignal.timeout(1000)
        });
      } catch {
        await delay(100);
        continue;
      }

      if (response.ok) {
        let result: unknown;

        try {
          result = await response.json();
        } catch {
          await delay(100);
          continue;
        }

        if (
          typeof result === "object" &&
          result !== null &&
          "result" in result &&
          typeof result.result === "string"
        ) {
          const actualChainId = Number(result.result);

          if (actualChainId !== expectedChainId) {
            throw new Error(
              `Anvil chain ID mismatch. Expected ${expectedChainId}, received ${actualChainId}.`
            );
          }

          return;
        }
      }

      await delay(100);
    }

    throw new Error(
      `Anvil did not become ready within ${timeoutMs} ms at ${endpoint}. Stderr: ${getStderr() || "No stderr output captured."}`
    );
  }
}
