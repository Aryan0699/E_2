import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Makes sure no process the framework started outlives it.
 *
 * - Every spawned root process (core `npm run http`, Anvil) is recorded in memory and in
 *   <instancesRoot>/processes.json together with its start time.
 * - If the run crashes (uncaught error) or exits without a clean stop, killTrackedSync() kills
 *   every recorded process tree synchronously from the "exit" handler.
 * - If the framework was hard-killed (terminal closed, Task Manager), the next run calls
 *   reapLeftovers(), which kills the trees recorded in processes.json. A PID is only killed when
 *   the live process with that PID started at the recorded time, so a reused PID belonging to
 *   another program is never touched.
 * - On Windows, killing a tree whose leader already exited is not possible with taskkill /T,
 *   so killTree() walks the live process table (parent links) and kills the descendants directly.
 */

interface TrackedProcess {
  pid: number;
  /** Epoch ms when the framework spawned it. */
  startedAt: number;
}

interface LiveProcess {
  pid: number;
  parentPid: number;
  /** Epoch ms, or undefined if unknown. */
  createdAt?: number;
}

/** A live process counts as "ours" if it started within this window of the recorded spawn time. */
const START_TOLERANCE_MS = 15_000;

const isWindows = process.platform === "win32";
const tracked = new Map<number, TrackedProcess>();
let registryFile: string | undefined;

export function configureProcessRegistry(instancesRoot: string): void {
  registryFile = path.join(instancesRoot, "processes.json");
}

export function trackProcess(pid: number | undefined): void {
  if (!pid) return;
  tracked.set(pid, { pid, startedAt: Date.now() });
  persist();
}

export function untrackProcess(pid: number | undefined): void {
  if (!pid || !tracked.delete(pid)) return;
  persist();
}

function persist(): void {
  if (!registryFile) return;
  try {
    mkdirSync(path.dirname(registryFile), { recursive: true });
    writeFileSync(registryFile, JSON.stringify([...tracked.values()], null, 2));
  } catch {
    // Best effort: in-memory tracking still covers crashes of this run.
  }
}

/** Synchronous: safe to call from process.on("exit"). Kills every tracked tree. */
export function killTrackedSync(): void {
  if (tracked.size === 0) return;
  const live = isWindows ? safeSnapshotSync() : [];
  for (const entry of tracked.values()) {
    if (isWindows) {
      const pids = [entry.pid, ...descendantsOf(entry.pid, live, entry.startedAt)];
      for (const pid of pids.reverse()) {
        try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* already gone */ }
      }
    } else {
      try { process.kill(-entry.pid, "SIGKILL"); } catch { /* not a group leader or gone */ }
      try { process.kill(entry.pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  tracked.clear();
  persist();
}

/** Kills the trees left behind by an earlier run that died without cleaning up. */
export async function reapLeftovers(log: (message: string) => void = () => undefined): Promise<number> {
  if (!registryFile) return 0;
  let previous: TrackedProcess[] = [];
  try {
    previous = JSON.parse(readFileSync(registryFile, "utf8")) as TrackedProcess[];
  } catch {
    return 0;
  }
  if (!Array.isArray(previous) || previous.length === 0) return 0;

  const live = await snapshot();
  const byPid = new Map(live.map((p) => [p.pid, p]));
  let killed = 0;
  for (const entry of previous) {
    const proc = byPid.get(entry.pid);
    // Leader gone: its descendants may still run (Windows keeps them as orphans).
    const leaderIsOurs = proc !== undefined && startedNear(proc, entry.startedAt);
    const pids = [
      ...(leaderIsOurs ? [entry.pid] : []),
      ...descendantsOf(entry.pid, live, entry.startedAt),
    ];
    for (const pid of pids.reverse()) {
      if (await killOne(pid)) killed++;
    }
  }
  try { writeFileSync(registryFile, "[]"); } catch { /* ignore */ }
  if (killed > 0) log(`killed ${killed} leftover process(es) from an earlier run`);
  return killed;
}

/** Kills a tree even when its leader has already exited (Windows has no process groups). */
export async function killTree(pid: number, startedAt: number): Promise<void> {
  if (!isWindows) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
    return;
  }
  const live = await snapshot();
  const pids = [...(live.some((p) => p.pid === pid) ? [pid] : []), ...descendantsOf(pid, live, startedAt)];
  for (const target of pids.reverse()) await killOne(target);
}

export function trackedStartTime(pid: number | undefined): number | undefined {
  return pid ? tracked.get(pid)?.startedAt : undefined;
}

function startedNear(proc: LiveProcess, startedAt: number): boolean {
  return proc.createdAt !== undefined && Math.abs(proc.createdAt - startedAt) <= START_TOLERANCE_MS;
}

/**
 * All live descendants of rootPid. A child only counts if it started after the root was spawned,
 * which excludes unrelated processes that inherited a reused parent PID.
 */
function descendantsOf(rootPid: number, live: LiveProcess[], rootStartedAt: number): number[] {
  const result: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>(queue);
  while (queue.length) {
    const parent = queue.shift()!;
    for (const p of live) {
      if (p.parentPid !== parent || seen.has(p.pid)) continue;
      if (p.createdAt !== undefined && p.createdAt < rootStartedAt - START_TOLERANCE_MS) continue;
      seen.add(p.pid);
      result.push(p.pid);
      queue.push(p.pid);
    }
  }
  return result;
}

function killOne(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (isWindows) {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (error) => resolve(!error));
    } else {
      try { process.kill(pid, "SIGKILL"); resolve(true); } catch { resolve(false); }
    }
  });
}

const PS_SNAPSHOT =
  "Get-CimInstance Win32_Process | ForEach-Object { " +
  "'{0},{1},{2}' -f $_.ProcessId, $_.ParentProcessId, " +
  "$(if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { '' }) }";

function parseSnapshot(text: string): LiveProcess[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const [pid, parentPid, created] = line.trim().split(",");
    if (!pid || !parentPid) return [];
    return [{ pid: Number(pid), parentPid: Number(parentPid), ...(created ? { createdAt: Number(created) } : {}) }];
  });
}

function snapshot(): Promise<LiveProcess[]> {
  if (!isWindows) return posixSnapshot();
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS_SNAPSHOT],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve(error ? [] : parseSnapshot(stdout)));
  });
}

function safeSnapshotSync(): LiveProcess[] {
  try {
    return parseSnapshot(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS_SNAPSHOT],
      { windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 15_000 }));
  } catch {
    return [];
  }
}

function posixSnapshot(): Promise<LiveProcess[]> {
  return new Promise((resolve) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,etimes="], (error, stdout) => {
      if (error) return resolve([]);
      const now = Date.now();
      resolve(stdout.split("\n").flatMap((line) => {
        const [pid, ppid, etimes] = line.trim().split(/\s+/);
        if (!pid || !ppid) return [];
        return [{ pid: Number(pid), parentPid: Number(ppid), ...(etimes ? { createdAt: now - Number(etimes) * 1000 } : {}) }];
      }));
    });
  });
}
