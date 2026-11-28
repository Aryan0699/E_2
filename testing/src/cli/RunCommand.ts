import type { CLICommandHandler, CLIOptions } from "./CLI.js";

export interface TestRunExecutor {
  execute(testCaseId?: string): Promise<void>;
}


export class RunCommand implements CLICommandHandler {
  constructor(
  private readonly testRunExecutor: TestRunExecutor
) {}
  async execute(options: CLIOptions): Promise<void> {
         if (
              options.testCaseId !== undefined &&
              options.testCaseId.trim().length === 0
) {
              throw new Error("Test case ID cannot be empty.");
}
        await this.testRunExecutor.execute(options.testCaseId);
  }
}