import { randomUUID } from "node:crypto";

import {
  isRedactionArtifactSource,
  RedactionScanner
} from "./RedactionScanner.js";

import { RedactionPolicy } from "./RedactionPolicy.js";

import type { SensitiveDataRegistry } from "./SensitiveDataRegistry.js";

import type {
  RedactionScannerResult,
  RedactionArtifactSource,
  RedactionScanStatus
} from "./RedactionScanner.js";

import type {
  RedactionPolicyResult
} from "./RedactionPolicy.js";

import type {
  SensitiveDataCategory,
  SensitiveDataSeverity
} from "./SensitiveDataRegistry.js";

export type RedactionAuditEventType =
  | "scan-completed"
  | "scan-partial"
  | "scan-failed"
  | "policy-evaluated"
  | "redaction-confirmed"
  | "redaction-unconfirmed"
  | "finding-permitted"
  | "finding-blocked";

export interface RedactionAuditBase {
  id: string;
  sequence: number;
  eventType: RedactionAuditEventType;
  timestamp: string;
}

export interface RedactionScanAuditEntry
  extends RedactionAuditBase {
  eventType:
    | "scan-completed"
    | "scan-partial"
    | "scan-failed";
  artifactId: string;
  source: RedactionArtifactSource;
  scanStatus: RedactionScanStatus;
}

export interface RedactionPolicyAuditEntry
  extends RedactionAuditBase {
  eventType: "policy-evaluated";
  findingId: string;
  artifactId: string;
  source: RedactionArtifactSource;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
  action: "redact" | "permit" | "block";
  matchedRuleId: string | null;
  disposition: "exposed" | "redacted" | "permitted";
}

export interface RedactionOutcomeAuditEntry
  extends RedactionAuditBase {
  eventType:
    | "redaction-confirmed"
    | "redaction-unconfirmed"
    | "finding-permitted"
    | "finding-blocked";
  findingId: string;
  artifactId: string;
  source: RedactionArtifactSource;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
}

export type RedactionAuditEntry =
  | RedactionScanAuditEntry
  | RedactionPolicyAuditEntry
  | RedactionOutcomeAuditEntry;

type RedactionAuditEntryInput<T> =
  T extends RedactionAuditEntry
    ? Omit<T, "id" | "sequence" | "timestamp">
    : never;

export interface RedactionAuditSummary {
  totalEvents: number;
  scanEvents: number;
  policyEvents: number;
  confirmedRedactions: number;
  unconfirmedRedactions: number;
  permittedFindings: number;
  blockedFindings: number;
}

export interface RedactionAuditExport {
  generatedAt: string;
  entries: RedactionAuditEntry[];
  summary: RedactionAuditSummary;
}

export class RedactionAudit {
  private readonly entries: RedactionAuditEntry[] = [];

  private sequence = 0;

  constructor(
    private readonly clock: () => Date = () => new Date()
  ) {
    if (typeof clock !== "function") {
      throw new Error("Redaction audit clock must be a function.");
    }
  }

  recordScan(result: RedactionScannerResult): void {
    this.validateScanResult(result);

    for (const artifact of result.artifacts) {
      const eventType = this.getScanEventType(
        artifact.scanStatus
      );

      this.append({
        eventType,
        artifactId: artifact.id,
        source: artifact.source,
        scanStatus: artifact.scanStatus
      });
    }
  }

  recordPolicyEvaluation(result: RedactionPolicyResult): void {
    this.validatePolicyResult(result);

    for (const decision of result.decisions) {
      this.append({
        eventType: "policy-evaluated",
        findingId: decision.findingId,
        artifactId: decision.artifactId,
        source: decision.source,
        category: decision.category,
        severity: decision.severity,
        action: decision.action,
        matchedRuleId: decision.matchedRuleId,
        disposition: decision.disposition
      });

      if (decision.action === "redact") {
        this.append({
          eventType: decision.redactionConfirmed
            ? "redaction-confirmed"
            : "redaction-unconfirmed",
          findingId: decision.findingId,
          artifactId: decision.artifactId,
          source: decision.source,
          category: decision.category,
          severity: decision.severity
        });
      } else if (decision.action === "permit") {
        this.append({
          eventType: "finding-permitted",
          findingId: decision.findingId,
          artifactId: decision.artifactId,
          source: decision.source,
          category: decision.category,
          severity: decision.severity
        });
      } else {
        this.append({
          eventType: "finding-blocked",
          findingId: decision.findingId,
          artifactId: decision.artifactId,
          source: decision.source,
          category: decision.category,
          severity: decision.severity
        });
      }
    }
  }

  getEntries(): RedactionAuditEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  getEntriesForArtifact(
    artifactId: string
  ): RedactionAuditEntry[] {
    this.validateId(artifactId);

    return this.entries
      .filter((entry) => entry.artifactId === artifactId)
      .map((entry) => ({ ...entry }));
  }

  getEntriesForFinding(
    findingId: string
  ): RedactionAuditEntry[] {
    this.validateId(findingId);

    return this.entries
      .filter((entry) => {
        return (
          "findingId" in entry &&
          entry.findingId === findingId
        );
      })
      .map((entry) => ({ ...entry }));
  }

  getSummary(): RedactionAuditSummary {
    let scanEvents = 0;
    let policyEvents = 0;
    let confirmedRedactions = 0;
    let unconfirmedRedactions = 0;
    let permittedFindings = 0;
    let blockedFindings = 0;

    for (const entry of this.entries) {
      switch (entry.eventType) {
        case "scan-completed":
        case "scan-partial":
        case "scan-failed":
          scanEvents += 1;
          break;

        case "policy-evaluated":
          policyEvents += 1;
          break;

        case "redaction-confirmed":
          confirmedRedactions += 1;
          break;

        case "redaction-unconfirmed":
          unconfirmedRedactions += 1;
          break;

        case "finding-permitted":
          permittedFindings += 1;
          break;

        case "finding-blocked":
          blockedFindings += 1;
          break;
      }
    }

    return {
      totalEvents: this.entries.length,
      scanEvents,
      policyEvents,
      confirmedRedactions,
      unconfirmedRedactions,
      permittedFindings,
      blockedFindings
    };
  }

  export(): RedactionAuditExport {
    return {
      generatedAt: this.getTimestamp(),
      entries: this.getEntries(),
      summary: this.getSummary()
    };
  }

  private append(
    entry: RedactionAuditEntryInput<RedactionAuditEntry>
  ): void {
    this.sequence += 1;

    const auditEntry = {
      ...entry,
      id: randomUUID(),
      sequence: this.sequence,
      timestamp: this.getTimestamp()
    } as RedactionAuditEntry;

    this.entries.push(auditEntry);
  }

  private getScanEventType(
    status: RedactionScanStatus
  ): RedactionScanAuditEntry["eventType"] {
    switch (status) {
      case "complete":
        return "scan-completed";

      case "partial":
        return "scan-partial";

      case "failed":
        return "scan-failed";
    }
  }

  private validateScanResult(
    result: RedactionScannerResult
  ): void {
    if (!result || typeof result !== "object") {
      throw new Error("Invalid redaction scanner result.");
    }

    if (!Array.isArray(result.artifacts)) {
      throw new Error("Redaction scanner artifacts must be an array.");
    }

    for (const artifact of result.artifacts) {
      this.validateId(artifact.id);

      if (
        !isRedactionArtifactSource(artifact.source)
      ) {
        throw new Error(
          `Invalid artifact source in scan result: ${artifact.id}`
        );
      }

      if (
        !["complete", "partial", "failed"].includes(
          artifact.scanStatus
        )
      ) {
        throw new Error(
          `Invalid scan status for artifact: ${artifact.id}`
        );
      }
    }
  }

  private validatePolicyResult(
    result: RedactionPolicyResult
  ): void {
    if (!result || typeof result !== "object") {
      throw new Error("Invalid redaction policy result.");
    }

    if (!Array.isArray(result.decisions)) {
      throw new Error("Redaction policy decisions must be an array.");
    }

    for (const decision of result.decisions) {
      this.validateId(decision.id);
      this.validateId(decision.findingId);
      this.validateId(decision.artifactId);

      if (
        !isRedactionArtifactSource(decision.source)
      ) {
        throw new Error(
          `Invalid artifact source in policy decision: ${decision.id}`
        );
      }

      if (
        !["redact", "permit", "block"].includes(decision.action)
      ) {
        throw new Error(
          `Invalid policy action in decision: ${decision.id}`
        );
      }

      if (
        !["exposed", "redacted", "permitted"].includes(
          decision.disposition
        )
      ) {
        throw new Error(
          `Invalid disposition in decision: ${decision.id}`
        );
      }

      if (typeof decision.redactionConfirmed !== "boolean") {
        throw new Error(
          `Invalid redaction confirmation in decision: ${decision.id}`
        );
      }

      if (
        decision.redactionConfirmed &&
        (decision.action !== "redact" ||
          decision.disposition !== "redacted")
      ) {
        throw new Error(
          `Inconsistent redaction confirmation in decision: ${decision.id}`
        );
      }
    }
  }

  private getTimestamp(): string {
    const timestamp = this.clock();

    if (
      !(timestamp instanceof Date) ||
      Number.isNaN(timestamp.getTime())
    ) {
      throw new Error("Redaction audit clock returned an invalid date.");
    }

    return timestamp.toISOString();
  }

  private validateId(id: string): void {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new Error("Audit reference ID must be non-empty.");
    }
  }
}

export interface SanitizedOutput {
  content: string;
  redactedOccurrences: number;
  audit: RedactionAuditSummary;
}

/**
 * Replaces every registered sensitive value in testing's OWN output (persisted results,
 * reports) with `[REDACTED:<category>:<ruleId>]`, re-scans the result and throws if any
 * value survives, so plaintext fixtures are never written. Scan and policy decisions are
 * recorded in a RedactionAudit, which holds no values.
 */
export function sanitizeOutput(
  content: string,
  registry: SensitiveDataRegistry,
  source: "report" | "persisted-results",
  artifactId: string = source
): SanitizedOutput {
  const audit = new RedactionAudit();

  if (registry.size() === 0) {
    return { content, redactedOccurrences: 0, audit: audit.getSummary() };
  }

  const scan = new RedactionScanner(registry).scan([
    { id: artifactId, source, content }
  ]);
  audit.recordScan(scan);

  let redactedOccurrences = 0;

  // Replace from the end so earlier offsets stay valid; skip spans overlapping a kept one.
  const redactText = (text: string): string => {
    const matches = registry
      .scan(text)
      .sort((a, b) => b.start - a.start || b.end - a.end);
    let result = text;
    let lowerBound = Number.POSITIVE_INFINITY;
    for (const match of matches) {
      if (match.end > lowerBound) {
        continue;
      }
      result =
        result.slice(0, match.start) +
        `[REDACTED:${match.category}:${match.ruleId}]` +
        result.slice(match.end);
      lowerBound = match.start;
      redactedOccurrences += 1;
    }
    return result;
  };

  // Persisted results are JSON: redact inside string values only, so numbers, keys and
  // structure are never rewritten into invalid JSON.
  const parsed = source === "persisted-results" ? tryParseJson(content) : undefined;
  const strings: string[] = [];
  let sanitized: string;
  if (parsed !== undefined) {
    const walk = (value: unknown): unknown => {
      if (typeof value === "string") {
        const redacted = redactText(value);
        strings.push(redacted);
        return redacted;
      }
      if (Array.isArray(value)) return value.map(walk);
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, walk(entry)]));
      }
      return value;
    };
    sanitized = JSON.stringify(walk(parsed));
  } else {
    sanitized = redactText(content);
    strings.push(sanitized);
  }

  // Re-check what is left, ignoring the markers themselves (their ids may contain digits).
  const remaining = strings.some(
    (text) => registry.scan(text.replace(/\[REDACTED:[^\]]*\]/g, " ")).length > 0
  );
  if (remaining) {
    throw new Error(
      `Refusing to write ${source}: sensitive values remain after redaction.`
    );
  }

  const policy = new RedactionPolicy([], "redact").evaluate({
    findings: scan.findings,
    artifactSources: new Map([[artifactId, source]]),
    successfullyRedactedFindingIds: scan.findings.map((finding) => finding.id)
  });
  audit.recordPolicyEvaluation(policy);

  return { content: sanitized, redactedOccurrences, audit: audit.getSummary() };
}

function tryParseJson(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return undefined;
  }
}
