import type { ChildProcess } from "node:child_process";
import type { PlatformAdapter } from "./PlatformAdapter.js";
import { posixVirtualEnvPython } from "./PlatformAdapter.js";

export class LinuxPlatformAdapter implements PlatformAdapter {
  getSpawnOptions(): { detached: boolean } {
    return {
      detached: true
    };
  }

    async terminateProcess(
    child: ChildProcess,
    force: boolean
  ): Promise<void> {
    // The group leader (e.g. npm) may have exited while its children (core, python, simulator Anvil)
    // still run in its process group: a forced stop always signals the group when the pid is known.
    if ((child.exitCode !== null || child.signalCode !== null) && (!force || !child.pid)) {
      return;
    }

    if (!child.pid) {
      throw new Error(
        "Cannot terminate a process without a valid process ID."
      );
    }

    try {
      process.kill(
        -child.pid,
        force ? "SIGKILL" : "SIGTERM"
      );
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ESRCH"
      ) {
        return;
      }

      throw error;
    }
  }


  resolveCommand(command: string, args: string[]): { command: string; args: string[] } {
    return { command, args };
  }

  virtualEnvPython(venvDirectory: string): string {
    return posixVirtualEnvPython(venvDirectory);
  }
}
