import type  { CLICommandHandler, CLIOptions } from "./CLI.js";

export interface TestRunComparator {
  compare(runId: string): Promise<void>;
}

export class CompareCommand implements CLICommandHandler{
  constructor(
    private readonly testRunComparator: TestRunComparator
  ) {}

  async execute(options: CLIOptions): Promise<void> {
         if (
            options.runId === undefined ||
            options.runId.trim().length === 0
  ) {
            throw new Error("Run ID is required for comparison.");
  }

         await this.testRunComparator.compare(options.runId);
}
}
