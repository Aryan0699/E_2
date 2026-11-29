import type { CLICommandHandler, CLIOptions } from "./CLI.js";

export interface CompareRequest {
  /** Specific stored runs, in the order to show them. */
  runIds: string[];
  /** Or: every stored run of one test case, oldest first. */
  testCaseId?: string;
}

export interface TestRunComparator {
  compare(request: CompareRequest): Promise<void>;
}

/** Compares STORED results only; never starts an instance or calls the LLM. */
export class CompareCommand implements CLICommandHandler {
  constructor(
    private readonly testRunComparator: TestRunComparator
  ) {}

  async execute(options: CLIOptions): Promise<void> {
    const runIds = options.runIds ?? [];
    if (runIds.length === 0 && !options.testCaseId?.trim()) {
      throw new Error(
        "Compare needs --run-id <id> --run-id <id> (two or more) or --test-case <id>."
      );
    }
    if (runIds.length === 1 && !options.testCaseId) {
      throw new Error("Give at least two --run-id values, or use --test-case <id>.");
    }

    await this.testRunComparator.compare({
      runIds,
      ...(options.testCaseId !== undefined ? { testCaseId: options.testCaseId } : {}),
    });
  }
}
