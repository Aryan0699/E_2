import type { ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import type { PlatformAdapter } from "./PlatformAdapter.js";

export class WindowsPlatformAdapter implements PlatformAdapter {
  getSpawnOptions(): { detached: boolean } {
    return {
      detached: false
    };
  }

  async terminateProcess(
    child: ChildProcess,
    force: boolean
  ): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    if (!child.pid) {
      throw new Error(
        "Cannot terminate a process without a valid process ID."
      );
    }

    await new Promise<void>((resolve, reject) => {
      const args = [
        "/PID",
        String(child.pid),
        "/T",
        ...(force ? ["/F"] : [])
      ];

      execFile("taskkill", args, (error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }
}