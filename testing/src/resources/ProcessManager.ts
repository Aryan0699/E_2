import { spawn } from "node:child_process";
import type {
  ChildProcess,
  SpawnOptions,
  StdioOptions
} from "node:child_process";

import type { PlatformAdapter } from "./platforms/PlatformAdapter.js";
import { killTree, trackProcess, trackedStartTime, untrackProcess } from "./ProcessReaper.js";

export interface ProcessStartOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio: StdioOptions;
}

export interface ProcessManagerOptions {
  platformAdapter: PlatformAdapter;
}

export class ProcessManager {
  private readonly platformAdapter: PlatformAdapter;

  constructor(options: ProcessManagerOptions) {
    this.platformAdapter = options.platformAdapter;
  }

  async start(
    options: ProcessStartOptions
  ): Promise<ChildProcess> {
    const spawnOptions: SpawnOptions = {
      ...this.platformAdapter.getSpawnOptions(),
      stdio: options.stdio,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {})
    };

    const child = spawn(
      options.command,
      options.args,
      spawnOptions
    );

    return new Promise((resolve, reject) => {
      child.once("spawn", () => {
        // Recorded so a crash or a later run can still kill this tree (see ProcessReaper).
        trackProcess(child.pid);
        child.once("exit", () => {
          // Keep tracking until descendants are confirmed dead in stop(); only forget a clean exit.
          if (child.exitCode === 0) untrackProcess(child.pid);
        });
        resolve(child);
      });
      child.once("error", reject);
    });
  }

  async stop(
    child: ChildProcess,
    gracefulTimeoutMs: number
  ): Promise<void> {
    if (
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      // Leader gone: make sure no descendant of its process group survives.
      await this.platformAdapter.terminateProcess(child, true).catch(() => undefined);
      // Windows has no process groups and taskkill /T cannot reach orphans of a dead leader.
      if (child.pid) await killTree(child.pid, trackedStartTime(child.pid) ?? 0).catch(() => undefined);
      untrackProcess(child.pid);
      return;
    }

    if (
      !Number.isFinite(gracefulTimeoutMs) ||
      gracefulTimeoutMs <= 0
    ) {
      throw new Error(
        "Graceful shutdown timeout must be a positive number."
      );
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const finish = (error?: Error) => {
        if (settled) {
          return;
        }

        settled = true;
        clearTimeout(timeout);
        clearTimeout(deadline);
        child.removeListener("close", onClose);
        child.removeListener("error", onError);

        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const onClose = () => finish();
      const onError = (error: Error) => finish(error);

      child.once("close", onClose);
      child.once("error", onError);

      let forced = false;
      const force = () => {
        if (forced || settled) {
          return;
        }
        forced = true;
        clearTimeout(timeout);
        void this.platformAdapter
          .terminateProcess(child, true)
          .catch((error: unknown) => {
            // The process may have exited between the check and the kill.
            if (child.exitCode !== null || child.signalCode !== null) {
              finish();
              return;
            }
            finish(
              error instanceof Error
                ? error
                : new Error(String(error))
            );
          });
      };

      const timeout = setTimeout(force, gracefulTimeoutMs);
      // "close" waits for every stdio pipe; a descendant that escaped the group keeps them open forever.
      // After the forced kill has had time to work, stop waiting and drop the pipes.
      const deadline = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, gracefulTimeoutMs + 5_000);
      deadline.unref();

      // A graceful request can be refused (e.g. Windows console processes only
      // accept taskkill /F); escalate to a forced stop instead of failing.
      void this.platformAdapter
        .terminateProcess(child, false)
        .catch(force);
    });

    // The leader is gone now; on Windows its children (e.g. node server, Python firewall workers)
    // can survive as orphans. Kill whatever is left of the tree, then stop tracking it.
    if (child.pid) await killTree(child.pid, trackedStartTime(child.pid) ?? 0).catch(() => undefined);
    untrackProcess(child.pid);
  }
}
