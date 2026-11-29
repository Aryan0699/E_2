import type {
  AggregationSummary,
  ResultAggregation
} from "./ResultAggregator.js";

export type ReportFormat =
  | "json"
  | "markdown"
  | "html";

export interface ReportGeneratorInput {
  title: string;
  generatedAt: string;
  summary: AggregationSummary;
  runs: ResultAggregation[];
  metadata?: Record<string, unknown>;
}

export interface GeneratedReport {
  format: ReportFormat;
  content: string;
  generatedAt: string;
  fileExtension: string;
  mimeType: string;
}

export interface ReportGeneratorOptions {
  clock?: () => Date;
}

export class ReportGenerator {
  private readonly clock: () => Date;

  constructor(options: ReportGeneratorOptions = {}) {
    this.clock = options.clock ?? (() => new Date());
  }

  generate(
    input: ReportGeneratorInput,
    format: ReportFormat
  ): GeneratedReport {
    this.validateInput(input);

    const generatedAt = this.getTimestamp();

    let content: string;
    let fileExtension: string;
    let mimeType: string;

    switch (format) {
      case "json":
        content = this.generateJson(input, generatedAt);
        fileExtension = "json";
        mimeType = "application/json";
        break;

      case "markdown":
        content = this.generateMarkdown(input, generatedAt);
        fileExtension = "md";
        mimeType = "text/markdown";
        break;

      case "html":
        content = this.generateHtml(input, generatedAt);
        fileExtension = "html";
        mimeType = "text/html";
        break;

      default:
        throw new Error(
          `Unsupported report format "${String(format)}".`
        );
    }

    return {
      format,
      content,
      generatedAt,
      fileExtension,
      mimeType
    };
  }

  private generateJson(
    input: ReportGeneratorInput,
    generatedAt: string
  ): string {
    return JSON.stringify(
      {
        title: input.title,
        generatedAt,
        sourceGeneratedAt: input.generatedAt,
        summary: input.summary,
        runs: input.runs,
        ...(input.metadata !== undefined
          ? { metadata: input.metadata }
          : {})
      },
      null,
      2
    );
  }

  private generateMarkdown(
    input: ReportGeneratorInput,
    generatedAt: string
  ): string {
    const summary = input.summary;

    const lines = [
      `# ${this.escapeMarkdown(input.title)}`,
      "",
      `Generated: ${generatedAt}`,
      "",
      "## Summary",
      "",
      `- Total runs: ${summary.totalRuns}`,
      `- Total repetitions: ${summary.totalRepetitions}`,
      `- Total results: ${summary.totalResults}`,
      `- Passed: ${summary.passed}`,
      `- Failed: ${summary.failed}`,
      `- Skipped: ${summary.skipped}`,
      `- Other: ${summary.other}`,
      `- Success rate: ${summary.successRate.toFixed(2)}%`,
      `- Total duration: ${summary.durationMs} ms`,
      "",
      "## Run Details",
      "",
      "| Run ID | Test Case | Status | Results | Passed | Failed | Success Rate |",
      "|---|---|---|---:|---:|---:|---:|"
    ];

    for (const run of input.runs) {
      lines.push(
        `| ${this.escapeMarkdown(run.runId)} | ` +
        `${this.escapeMarkdown(run.testCaseId)} | ` +
        `${this.escapeMarkdown(run.runStatus)} | ` +
        `${run.totalResults} | ${run.passed} | ${run.failed} | ` +
        `${run.successRate.toFixed(2)}% |`
      );
    }

    lines.push(
      "",
      "## Result Statuses",
      ""
    );

    for (const status of summary.resultStatuses) {
      lines.push(
        `- ${this.escapeMarkdown(status.status)}: ${status.count}`
      );
    }

    if (input.metadata !== undefined) {
      lines.push(
        "",
        "## Metadata",
        "",
        "```json",
        JSON.stringify(input.metadata, null, 2),
        "```"
      );
    }

    return lines.join("\n");
  }

  private generateHtml(
    input: ReportGeneratorInput,
    generatedAt: string
  ): string {
    const summary = input.summary;

    const runRows = input.runs.map((run) => `
      <tr>
        <td>${this.escapeHtml(run.runId)}</td>
        <td>${this.escapeHtml(run.testCaseId)}</td>
        <td>${this.escapeHtml(run.runStatus)}</td>
        <td>${run.totalResults}</td>
        <td>${run.passed}</td>
        <td>${run.failed}</td>
        <td>${run.successRate.toFixed(2)}%</td>
      </tr>
    `).join("");

    const statusRows = summary.resultStatuses.map(
      (status) => `
        <tr>
          <td>${this.escapeHtml(status.status)}</td>
          <td>${status.count}</td>
        </tr>
      `
    ).join("");

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${this.escapeHtml(input.title)}</title>
<style>
body{font-family:Arial,sans-serif;margin:32px;color:#222}
h1,h2{margin-bottom:12px}
table{border-collapse:collapse;width:100%;margin:16px 0 28px}
th,td{border:1px solid #ddd;padding:10px;text-align:left}
th{background:#f3f3f3}
.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.metric{border:1px solid #ddd;padding:14px;border-radius:6px}
.metric strong{display:block;font-size:22px;margin-top:6px}
</style>
</head>
<body>
<h1>${this.escapeHtml(input.title)}</h1>
<p>Generated: ${this.escapeHtml(generatedAt)}</p>
<h2>Summary</h2>
<div class="summary">
<div class="metric">Total runs<strong>${summary.totalRuns}</strong></div>
<div class="metric">Repetitions<strong>${summary.totalRepetitions}</strong></div>
<div class="metric">Results<strong>${summary.totalResults}</strong></div>
<div class="metric">Passed<strong>${summary.passed}</strong></div>
<div class="metric">Failed<strong>${summary.failed}</strong></div>
<div class="metric">Success rate<strong>${summary.successRate.toFixed(2)}%</strong></div>
</div>
<h2>Run Details</h2>
<table>
<thead>
<tr>
<th>Run ID</th>
<th>Test Case</th>
<th>Status</th>
<th>Results</th>
<th>Passed</th>
<th>Failed</th>
<th>Success Rate</th>
</tr>
</thead>
<tbody>${runRows}</tbody>
</table>
<h2>Result Statuses</h2>
<table>
<thead><tr><th>Status</th><th>Count</th></tr></thead>
<tbody>${statusRows}</tbody>
</table>
</body>
</html>`;
  }

  private validateInput(
    input: ReportGeneratorInput
  ): void {
    if (
      !input ||
      typeof input.title !== "string" ||
      input.title.trim().length === 0 ||
      typeof input.generatedAt !== "string" ||
      !input.summary ||
      !Array.isArray(input.runs)
    ) {
      throw new Error(
        "Invalid report generator input."
      );
    }
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  private escapeMarkdown(value: string): string {
    return value
      .replace(/\|/g, "\\|")
      .replace(/\r?\n/g, " ")
      .replace(/`/g, "\\`");
  }

  private getTimestamp(): string {
    const date = this.clock();

    if (
      !(date instanceof Date) ||
      Number.isNaN(date.getTime())
    ) {
      throw new Error(
        "Report generator clock returned an invalid date."
      );
    }

    return date.toISOString();
  }
}