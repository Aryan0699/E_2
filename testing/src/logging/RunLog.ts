import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export type LogLevel = "INFO" | "WARN" | "ERROR";

export interface CaseLogContext {
  testCaseId: string;
  testRunId: string;
}

interface CaseFiles {
  framework: string;
  core: string;
}

const caseContext = new AsyncLocalStorage<CaseLogContext>();

export class RunLog {
  static current: RunLog | undefined;

  readonly directory: string;
  private readonly runFile: string;
  private readonly cases = new Map<string, CaseFiles>();
  private readonly workerCase = new Map<string, CaseLogContext>();
  private readonly pendingCore = new Map<string, string[]>();
  private caseCounter = 0;

  constructor(rootDirectory: string, suiteName: string) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    this.directory = path.join(rootDirectory, `${stamp}-${safe(suiteName)}`);
    mkdirSync(this.directory, { recursive: true });
    this.runFile = path.join(this.directory, "run.framework.log");
  }

  static start(rootDirectory: string, suiteName: string): RunLog {
    RunLog.current = new RunLog(rootDirectory, suiteName);
    return RunLog.current;
  }

  static runInCase<T>(context: CaseLogContext, operation: () => Promise<T>): Promise<T> {
    RunLog.current?.filesFor(context);
    return caseContext.run(context, operation);
  }

  filesFor(context: CaseLogContext): CaseFiles {
    let files = this.cases.get(context.testRunId);
    if (!files) {
      this.caseCounter += 1;
      const base = `${String(this.caseCounter).padStart(2, "0")}-${safe(context.testCaseId)}-${context.testRunId.slice(0, 8)}`;
      files = {
        framework: path.join(this.directory, `${base}.framework.log`),
        core: path.join(this.directory, `${base}.core.log`),
      };
      this.cases.set(context.testRunId, files);
      write(files.framework, `${timestamp()} INFO  test case "${context.testCaseId}" (run ${context.testRunId})`);
    }
    return files;
  }

  caseFiles(): ReadonlyMap<string, CaseFiles> {
    return this.cases;
  }

  write(level: LogLevel, message: string): void {
    const context = caseContext.getStore();
    const file = context ? this.filesFor(context).framework : this.runFile;
    write(file, `${timestamp()} ${level.padEnd(5)} ${message}`);
  }

  bindWorker(workerId: string): void {
    const context = caseContext.getStore();
    if (!context) return;
    this.workerCase.set(workerId, context);
    const pending = this.pendingCore.get(workerId) ?? [];
    this.pendingCore.delete(workerId);
    const file = this.filesFor(context).core;
    for (const line of pending) write(file, line);
  }

  unbindWorker(workerId: string): void {
    this.workerCase.delete(workerId);
  }

  private readonly recentCore = new Map<string, { at: number; line: string }[]>();

  /** Everything this worker's core printed at or after `since` (epoch ms), oldest first. */
  coreLinesSince(workerId: string, since: number): string[] {
    return (this.recentCore.get(workerId) ?? []).filter((entry) => entry.at >= since).map((entry) => entry.line);
  }

  coreLine(workerId: string, line: string): void {
    const recent = this.recentCore.get(workerId) ?? [];
    recent.push({ at: Date.now(), line });
    if (recent.length > 20_000) recent.splice(0, recent.length - 20_000);
    this.recentCore.set(workerId, recent);
    const stamped = `${timestamp()} [${workerId}] ${line}`;
    const context = this.workerCase.get(workerId);
    if (context) {
      write(this.filesFor(context).core, stamped);
      return;
    }
    // Unbound workers (idle in the pool) keep printing: write straight to their own file instead of
    // buffering every line in memory until the end of the run.
    write(path.join(this.directory, `unassigned-${safe(workerId)}.core.log`), stamped);
  }

  flushUnbound(): void {
    for (const [workerId, lines] of this.pendingCore) {
      const file = path.join(this.directory, `unassigned-${safe(workerId)}.core.log`);
      for (const line of lines) write(file, line);
    }
    this.pendingCore.clear();
  }
}

export function log(message: string, level: LogLevel = "INFO"): void {
  RunLog.current?.write(level, message);
}

export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause !== undefined ? ` (cause: ${errorText(error.cause)})` : "";
  return `${error.message}${cause}`;
}

let writeFailures = 0;

/**
 * Appends one log line. On Windows (especially inside OneDrive-synced folders) a write can fail
 * transiently with UNKNOWN / EBUSY / EPERM while the file is locked by sync or antivirus.
 * Retry a few times; if it still fails, drop the line and warn instead of crashing the whole run.
 */
function write(file: string, line: string): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      appendFileSync(file, `${line}\n`, "utf8");
      return;
    } catch (error) {
      if (attempt === 4) {
        writeFailures++;
        if (writeFailures <= 5) {
          process.stderr.write(`[run-log] could not write to ${file}: ${errorText(error)} (line dropped)\n`);
        }
        return;
      }
      const until = Date.now() + 20 * (attempt + 1);
      while (Date.now() < until) { /* brief synchronous back-off; log writes are synchronous */ }
    }
  }
}

function timestamp(): string {
  return new Date().toISOString();
}

function safe(text: string): string {
  return text.replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 60) || "unnamed";
}
