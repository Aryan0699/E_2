import type { ChildProcess, SpawnOptions } from "node:child_process";

export interface PlatformAdapter {
  getSpawnOptions(): Pick<SpawnOptions, "detached">;

  terminateProcess(
    child: ChildProcess,
    force: boolean
  ): Promise<void>;
}