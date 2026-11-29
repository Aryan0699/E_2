import type {
  AggregationSummary,
  ResultAggregation
} from "./ResultAggregator.js";
import { sanitizeOutput } from "../redaction/RedactionAudit.js";
import type { SensitiveDataRegistry } from "../redaction/SensitiveDataRegistry.js";
import type { EvaluationSummary } from "../models/TestResult.js";
import type { RunComparison } from "./ResultAggregator.js";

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
  /** Fixture values of the reported test cases; replaced in the output before it is returned. */
  sensitiveData?: SensitiveDataRegistry;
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

    if (input.sensitiveData !== undefined) {
      content = sanitizeOutput(content, input.sensitiveData, "report").content;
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
      `- Errored: ${summary.errored}`,
      `- Inconclusive: ${summary.inconclusive}`,
      `- Skipped: ${summary.skipped}`,
      `- Other: ${summary.other}`,
      `- Success rate: ${summary.successRate.toFixed(2)}%`,
      `- Total duration: ${summary.durationMs} ms`,
      "",
      "## Evaluation Breakdown",
      "",
      `- All checks: ${this.formatSummary(summary.evaluation)}`,
      `- Redaction checks: ${this.formatSummary(summary.redaction)}`,
      "",
      "| Evaluator | Total | Passed | Failed | Inconclusive |",
      "|---|---:|---:|---:|---:|",
      ...summary.categories.map((c) =>
        `| ${this.escapeMarkdown(c.category)} | ${c.totalChecks} | ${c.passedChecks} | ${c.failedChecks} | ${c.inconclusiveChecks} |`),
      "",
      "## Run Details",
      "",
      "| Run ID | Test Case | Status | Repetitions | Passed | Failed | Errored | Inconclusive | Success Rate | Stability | Redaction checks | Duration |",
      "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|"
    ];

    for (const run of input.runs) {
      lines.push(
        `| ${this.escapeMarkdown(run.runId)} | ` +
        `${this.escapeMarkdown(run.testCaseId)} | ` +
        `${this.escapeMarkdown(run.runStatus)} | ` +
        `${run.totalResults} | ${run.passed} | ${run.failed} | ${run.errored} | ${run.inconclusive} | ` +
        `${run.successRate.toFixed(2)}% | ${run.stability.toFixed(0)}% | ` +
        `${run.redaction.passedChecks}/${run.redaction.totalChecks} passed | ${run.durationMs ?? "-"} ms |`
      );
    }

    for (const run of input.runs) {
      lines.push(
        "",
        `## ${this.escapeMarkdown(run.testCaseId)}: checks (${run.totalResults} repetition(s))`,
        "",
        "| Check | Passed | Failed | Inconclusive | Expected | Actual (last repetition) |",
        "|---|---:|---:|---:|---|---|",
        ...run.checks.map((check) =>
          `| ${this.escapeMarkdown(check.checkName)} | ${check.passed} | ${check.failed} | ${check.inconclusive} | ` +
          `${this.formatValue(check.expected)} | ${this.formatValue(check.lastActual)} |`),
      );
      if (run.checks.length === 0) {
        lines.push("| (no checks: the test case did not run) | | | | | |");
      }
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
<div class="metric">Errored<strong>${summary.errored}</strong></div>
<div class="metric">Inconclusive<strong>${summary.inconclusive}</strong></div>
<div class="metric">Success rate<strong>${summary.successRate.toFixed(2)}%</strong></div>
</div>
<h2>Evaluation Breakdown</h2>
<ul>
<li>All checks: ${this.formatSummary(summary.evaluation)}</li>
<li>Redaction checks: ${this.formatSummary(summary.redaction)}</li>
</ul>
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

  /** Markdown comparison of stored runs (produced by ResultAggregator.compareRuns). */
  generateComparison(comparison: RunComparison, title: string): GeneratedReport {
    const lines = [
      `# ${this.escapeMarkdown(title)}`,
      "",
      `Generated: ${this.getTimestamp()}`,
      "",
      "## Runs",
      "",
      "| # | Run ID | Test Case | Started | Repetitions | Passed | Failed | Errored | Inconclusive | Success Rate | Stability | Redaction checks |",
      "|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|",
      ...comparison.runs.map((run, index) =>
        `| ${index + 1} | ${this.escapeMarkdown(run.runId)} | ${this.escapeMarkdown(run.testCaseId)} | ${run.startedAt ?? "-"} | ` +
        `${run.totalResults} | ${run.passed} | ${run.failed} | ${run.errored} | ${run.inconclusive} | ` +
        `${run.successRate.toFixed(2)}% | ${run.stability.toFixed(0)}% | ${run.redaction.passedChecks}/${run.redaction.totalChecks} |`),
      "",
      "## Checks that differ between runs (pass rate)",
      "",
    ];
    if (comparison.checkDifferences.length === 0) {
      lines.push("No check changed its pass rate.");
    } else {
      lines.push(
        `| Check | ${comparison.runs.map((_, index) => `#${index + 1}`).join(" | ")} |`,
        `|---|${comparison.runs.map(() => "---:").join("|")}|`,
        ...comparison.checkDifferences.map((row) =>
          `| ${this.escapeMarkdown(row.checkName)} | ${row.passRates.map((rate) => (rate === null ? "n/a" : `${rate.toFixed(0)}%`)).join(" | ")} |`),
      );
    }
    return {
      format: "markdown",
      content: lines.join("\n") + "\n",
      generatedAt: this.getTimestamp(),
      fileExtension: "md",
      mimeType: "text/markdown",
    };
  }

  /** Compact one-cell rendering of an expected/actual value. */
  private formatValue(value: unknown): string {
    if (value === undefined || value === null) return "-";
    const text = typeof value === "string" ? value : JSON.stringify(value);
    const short = text.length > 120 ? `${text.slice(0, 117)}...` : text;
    return this.escapeMarkdown(short);
  }

  private formatSummary(summary: EvaluationSummary): string {
    return (
      `${summary.totalChecks} total, ${summary.passedChecks} passed, ` +
      `${summary.failedChecks} failed, ${summary.inconclusiveChecks} inconclusive`
    );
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