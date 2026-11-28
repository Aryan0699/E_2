export interface CLIOptions {
  command: "run" | "compare";
  testCaseId?: string;
  runId?: string;
}

export interface CLICommandHandler {
  execute(options: CLIOptions): Promise<void>;
}

export class CLI {
  constructor(
    private readonly runCommand: CLICommandHandler,
    private readonly compareCommand: CLICommandHandler
  ) {}
  async execute(options: CLIOptions): Promise<void> {
  switch (options.command) {
    case "run":
      await this.runCommand.execute(options);
      break;

    case "compare":
      await this.compareCommand.execute(options);
      break;

    default:
      throw new Error(`Unsupported command: ${options.command}`);
  }
}
}