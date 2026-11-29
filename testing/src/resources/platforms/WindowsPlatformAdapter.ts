import type { ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import path from "node:path";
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

  /**
   * Batch shims (npm, npx, ...) cannot be spawned without a shell on Windows, so
   * non-.exe commands run through cmd.exe. taskkill /T still stops the whole tree.
   */
  resolveCommand(command: string, args: string[]): { command: string; args: string[] } {
    if (/\.exe$/i.test(command)) {
      return { command, args };
    }
    return { command: "cmd.exe", args: ["/d", "/s", "/c", command, ...args] };
  }

  virtualEnvPython(venvDirectory: string): string {
    return path.join(venvDirectory, "Scripts", "python.exe");
  }
}
