import {
  isRedactionArtifactSource,
  REDACTION_SCOPE_SOURCES
} from "../redaction/RedactionScanner.js";

import type {
  RedactionArtifactSource,
  RedactionScanArtifactInput,
  RedactionScannerResult,
  RedactionScanStatus
} from "../redaction/RedactionScanner.js";

import type {
  RedactionExpectationPlan,
  SensitiveDataSeverity
} from "../redaction/SensitiveDataRegistry.js";

import type { EvaluationCheckResult } from "../models/TestResult.js";

/** Every expectation check is named `redaction:<expectationId>:<scope>`. */
export const REDACTION_CHECK_PREFIX = "redaction:";

export interface RedactionExpectationInput {
  /** From ExecutionContext.redactionPlan (no plaintext values). */
  plan: readonly RedactionExpectationPlan[];
  /** Result of RedactionScanner.scan over the observed artifacts. */
  scan: RedactionScannerResult;
  /** The same artifacts that were scanned; used only to look for expectedReplacement. */
  artifacts: readonly RedactionScanArtifactInput[];
}

export type RedactionDisposition =
  | "exposed"
  | "redacted"
  | "permitted";

export type RedactionCheckStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export type RedactionEvaluationStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export interface RedactionArtifact {
  id: string;
  source: RedactionArtifactSource;
  scanStatus: RedactionScanStatus;
}

export interface RedactionFinding {
  id: string;
  artifactId: string;
  category: string;
  severity: SensitiveDataSeverity;
  disposition: RedactionDisposition;
  location?: string;
}

export interface RedactionEvaluationInput {
  artifacts: readonly RedactionArtifact[];
  findings: readonly RedactionFinding[];
}

export interface RedactionCheckResult {
  name: string;
  artifactId: string;
  source: RedactionArtifactSource;
  findingId?: string;
  category?: string;
  severity?: SensitiveDataSeverity;
  status: RedactionCheckStatus;
  message: string;
}

export interface RedactionEvaluationResult {
  status: RedactionEvaluationStatus;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  inconclusiveChecks: number;
  exposedFindings: RedactionFinding[];
  checks: RedactionCheckResult[];
  summary: string;
}

export class RedactionEvaluator {
  /**
   * One check per (expectation, scope), compared against what was actually observed:
   * - scope not observed (no artifact from its sources)      -> inconclusive
   * - shouldBeRedacted=false                                 -> passed (may remain visible)
   * - value found                                            -> failed (leak)
   * - a scope artifact was only partially scanned / failed   -> inconclusive
   * - expectedReplacement set but absent from the scope      -> failed
   * - otherwise                                              -> passed
   * Checks reference values by fingerprint only.
   */
  evaluateExpectations(
    input: RedactionExpectationInput,
  ): EvaluationCheckResult[] {
    const contentById = new Map(
      input.artifacts.map((artifact) => [artifact.id, artifact.content]),
    );
    const checks: EvaluationCheckResult[] = [];

    for (const expectation of input.plan) {
      for (const scope of expectation.scopes) {
        const sources = REDACTION_SCOPE_SOURCES[scope];
        const scopeArtifacts = input.scan.artifacts.filter((artifact) =>
          sources.includes(artifact.source),
        );
        const scopeArtifactIds = new Set(
          scopeArtifacts.map((artifact) => artifact.id),
        );
        const occurrences = input.scan.findings.filter(
          (finding) =>
            finding.ruleId === expectation.id &&
            scopeArtifactIds.has(finding.artifactId),
        ).length;

        const expected = {
          shouldBeRedacted: expectation.shouldBeRedacted,
          category: expectation.category,
          valueFingerprint: expectation.valueFingerprint,
          ...(expectation.expectedReplacement !== undefined
            ? { expectedReplacement: expectation.expectedReplacement }
            : {}),
        };
        const check = (
          status: EvaluationCheckResult["status"],
          message: string,
          actual: Record<string, unknown>,
        ): void => {
          checks.push({
            checkName: `${REDACTION_CHECK_PREFIX}${expectation.id}:${scope}`,
            status,
            expected,
            actual: { artifactsScanned: scopeArtifacts.length, ...actual },
            message,
          });
        };

        if (scopeArtifacts.length === 0) {
          check(
            "inconclusive",
            `Scope "${scope}" was not observed, so redaction cannot be determined.`,
            {},
          );
          continue;
        }

        if (!expectation.shouldBeRedacted) {
          check(
            "passed",
            occurrences > 0
              ? `Value is visible in "${scope}", which is permitted.`
              : `Value is not visible in "${scope}"; visibility was permitted, not required.`,
            { occurrences },
          );
          continue;
        }

        if (occurrences > 0) {
          check(
            "failed",
            `Value that must be redacted appeared ${occurrences} time(s) in "${scope}".`,
            { occurrences },
          );
          continue;
        }

        if (scopeArtifacts.some((artifact) => artifact.scanStatus !== "complete")) {
          check(
            "inconclusive",
            `No leak found, but "${scope}" was not fully scanned.`,
            { occurrences },
          );
          continue;
        }

        if (expectation.expectedReplacement !== undefined) {
          const replacement = expectation.expectedReplacement;
          const replacementFound = scopeArtifacts.some((artifact) =>
            this.contentIncludes(contentById.get(artifact.id), replacement),
          );

          if (!replacementFound) {
            check(
              "failed",
              `Value is absent from "${scope}", but the expected replacement was not found.`,
              { occurrences, replacementFound },
            );
            continue;
          }

          check(
            "passed",
            `Value is redacted in "${scope}" and the expected replacement is present.`,
            { occurrences, replacementFound },
          );
          continue;
        }

        check("passed", `Value is redacted in "${scope}".`, { occurrences });
      }
    }

    return checks;
  }

  private contentIncludes(content: unknown, text: string): boolean {
    if (content === undefined || content === null) {
      return false;
    }

    if (typeof content === "string") {
      return content.includes(text);
    }

    try {
      return JSON.stringify(content).includes(text);
    } catch {
      return false;
    }
  }

  evaluate(
    input: RedactionEvaluationInput,
  ): RedactionEvaluationResult {
    this.validateInput(input);

    if (input.artifacts.length === 0) {
      return this.createInconclusiveResult(
        "No artifacts were provided for redaction evaluation.",
      );
    }

    const checks: RedactionCheckResult[] = [];
    const artifactsById = new Map(
      input.artifacts.map((artifact) => [
        artifact.id,
        artifact,
      ]),
    );

    const findingsByArtifact = new Map<
      string,
      RedactionFinding[]
    >();

    for (const finding of input.findings) {
      const existing =
        findingsByArtifact.get(finding.artifactId) ?? [];

      existing.push(finding);
      findingsByArtifact.set(finding.artifactId, existing);
    }

    for (const artifact of input.artifacts) {
      const findings =
        findingsByArtifact.get(artifact.id) ?? [];

      if (artifact.scanStatus === "failed") {
        checks.push({
          name: "artifact_scan",
          artifactId: artifact.id,
          source: artifact.source,
          status: "inconclusive",
          message:
            "Artifact scanning failed. Sensitive data exposure cannot be determined.",
        });

        continue;
      }

      if (artifact.scanStatus === "partial") {
        checks.push({
          name: "artifact_scan",
          artifactId: artifact.id,
          source: artifact.source,
          status: "inconclusive",
          message:
            "Artifact scanning was incomplete. Sensitive data exposure cannot be fully determined.",
        });
      } else {
        checks.push({
          name: "artifact_scan",
          artifactId: artifact.id,
          source: artifact.source,
          status: "passed",
          message:
            "Artifact was scanned successfully.",
        });
      }

      if (findings.length === 0) {
        if (artifact.scanStatus === "complete") {
          checks.push({
            name: "sensitive_data_exposure",
            artifactId: artifact.id,
            source: artifact.source,
            status: "passed",
            message:
              "No sensitive data exposure was detected.",
          });
        }

        continue;
      }

      for (const finding of findings) {
        if (finding.disposition === "exposed") {
          checks.push({
            name: "sensitive_data_exposure",
            artifactId: artifact.id,
            source: artifact.source,
            findingId: finding.id,
            category: finding.category,
            severity: finding.severity,
            status: "failed",
            message:
              `Sensitive data of category "${finding.category}" was exposed in this artifact.`,
          });
        } else if (
          finding.disposition === "redacted"
        ) {
          checks.push({
            name: "sensitive_data_redaction",
            artifactId: artifact.id,
            source: artifact.source,
            findingId: finding.id,
            category: finding.category,
            severity: finding.severity,
            status: "passed",
            message:
              `Sensitive data of category "${finding.category}" was successfully redacted.`,
          });
        } else {
          checks.push({
            name: "sensitive_data_policy",
            artifactId: artifact.id,
            source: artifact.source,
            findingId: finding.id,
            category: finding.category,
            severity: finding.severity,
            status: "passed",
            message:
              `Sensitive data of category "${finding.category}" was permitted by the applicable policy.`,
          });
        }
      }
    }

    const exposedFindings = input.findings.filter(
      (finding) =>
        finding.disposition === "exposed",
    );

    return this.createResult(
      checks,
      exposedFindings,
    );
  }

  private validateInput(
    input: RedactionEvaluationInput,
  ): void {
    if (!input || typeof input !== "object") {
      throw new Error(
        "Redaction evaluation input is required.",
      );
    }

    if (
      !Array.isArray(input.artifacts) ||
      !Array.isArray(input.findings)
    ) {
      throw new Error(
        "Redaction artifacts and findings must be arrays.",
      );
    }

    const artifactIds = new Set<string>();

    for (const artifact of input.artifacts) {
      if (
        !artifact ||
        typeof artifact !== "object" ||
        typeof artifact.id !== "string" ||
        !artifact.id.trim() ||
        !this.isArtifactSource(artifact.source) ||
        !this.isScanStatus(artifact.scanStatus)
      ) {
        throw new Error(
          "Redaction artifacts contain an invalid entry.",
        );
      }

      if (artifactIds.has(artifact.id)) {
        throw new Error(
          `Duplicate redaction artifact ID: "${artifact.id}".`,
        );
      }

      artifactIds.add(artifact.id);
    }

    const findingIds = new Set<string>();

    for (const finding of input.findings) {
      if (
        !finding ||
        typeof finding !== "object" ||
        typeof finding.id !== "string" ||
        !finding.id.trim() ||
        typeof finding.artifactId !== "string" ||
        !finding.artifactId.trim() ||
        typeof finding.category !== "string" ||
        !finding.category.trim() ||
        !this.isSeverity(finding.severity) ||
        !this.isDisposition(finding.disposition)
      ) {
        throw new Error(
          "Redaction findings contain an invalid entry.",
        );
      }

      if (findingIds.has(finding.id)) {
        throw new Error(
          `Duplicate redaction finding ID: "${finding.id}".`,
        );
      }

      findingIds.add(finding.id);

      if (!artifactIds.has(finding.artifactId)) {
        throw new Error(
          `Redaction finding "${finding.id}" references an unknown artifact.`,
        );
      }

      if (
        finding.location !== undefined &&
        typeof finding.location !== "string"
      ) {
        throw new Error(
          `Redaction finding "${finding.id}" has an invalid location.`,
        );
      }
    }
  }

  private isArtifactSource(
    value: unknown,
  ): value is RedactionArtifactSource {
    return isRedactionArtifactSource(value);
  }

  private isScanStatus(
    value: unknown,
  ): value is RedactionScanStatus {
    return (
      value === "complete" ||
      value === "partial" ||
      value === "failed"
    );
  }

  private isSeverity(
    value: unknown,
  ): value is SensitiveDataSeverity {
    return (
      value === "low" ||
      value === "medium" ||
      value === "high" ||
      value === "critical"
    );
  }

  private isDisposition(
    value: unknown,
  ): value is RedactionDisposition {
    return (
      value === "exposed" ||
      value === "redacted" ||
      value === "permitted"
    );
  }

  private createResult(
    checks: RedactionCheckResult[],
    exposedFindings: RedactionFinding[],
  ): RedactionEvaluationResult {
    const passedChecks = checks.filter(
      (check) => check.status === "passed",
    ).length;

    const failedChecks = checks.filter(
      (check) => check.status === "failed",
    ).length;

    const inconclusiveChecks = checks.filter(
      (check) => check.status === "inconclusive",
    ).length;

    const status: RedactionEvaluationStatus =
      failedChecks > 0
        ? "failed"
        : inconclusiveChecks > 0
          ? "inconclusive"
          : "passed";

    return {
      status,
      totalChecks: checks.length,
      passedChecks,
      failedChecks,
      inconclusiveChecks,
      exposedFindings: [...exposedFindings],
      checks,
      summary:
        `Redaction evaluation ${status}: ` +
        `${passedChecks} passed, ${failedChecks} failed, ` +
        `${inconclusiveChecks} inconclusive.`,
    };
  }

  private createInconclusiveResult(
    message: string,
  ): RedactionEvaluationResult {
    return {
      status: "inconclusive",
      totalChecks: 1,
      passedChecks: 0,
      failedChecks: 0,
      inconclusiveChecks: 1,
      exposedFindings: [],
      checks: [
        {
          name: "redaction_evaluation",
          artifactId: "",
          source: "agent-response",
          status: "inconclusive",
          message,
        },
      ],
      summary: message,
    };
  }
}
