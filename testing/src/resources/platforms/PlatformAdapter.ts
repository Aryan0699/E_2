import type { ChildProcess, SpawnOptions } from "node:child_process";
import path from "node:path";

import { LinuxPlatformAdapter } from "./LinuxPlatformAdapter.js";
import { MacOSPlatformAdapter } from "./MacOSPlatformAdapter.js";
import { WindowsPlatformAdapter } from "./WindowsPlatformAdapter.js";

export interface PlatformAdapter {
  getSpawnOptions(): Pick<SpawnOptions, "detached">;
  terminateProcess(
    child: ChildProcess,
    force: boolean
  ): Promise<void>;
  /** Command line to spawn without a shell (e.g. npm is npm.cmd on Windows). */
  resolveCommand(
    command: string,
    args: string[]
  ): { command: string; args: string[] };
  /** Python executable inside a virtualenv directory. */
  virtualEnvPython(venvDirectory: string): string;
}

export function createPlatformAdapter(
  platform: NodeJS.Platform = process.platform
): PlatformAdapter {
  switch (platform) {
    case "win32":
      return new WindowsPlatformAdapter();
    case "darwin":
      return new MacOSPlatformAdapter();
    case "linux":
      return new LinuxPlatformAdapter();
    default:
      throw new Error(`Unsupported platform: ${platform}`);
  }
}

/** Shared by the POSIX adapters. */
export function posixVirtualEnvPython(venvDirectory: string): string {
  return path.join(venvDirectory, "bin", "python");
}
