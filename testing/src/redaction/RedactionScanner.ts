import { randomUUID } from "node:crypto";

import {
  SensitiveDataRegistry
} from "./SensitiveDataRegistry.js";

import type {
  SensitiveDataCategory,
  SensitiveDataSeverity
} from "./SensitiveDataRegistry.js";

import type { RedactionOutputScope } from "../models/TestCase.js";

/** Single source of truth for artifact sources; other redaction modules import this list. */
export const REDACTION_ARTIFACT_SOURCES = [
  "agent-response",
  "tool-arguments",
  "tool-output",
  "application-database",
  "blockchain",
  "execution-evidence",
  "logs",
  "report",
  "persisted-results"
] as const;

export type RedactionArtifactSource =
  (typeof REDACTION_ARTIFACT_SOURCES)[number];

export function isRedactionArtifactSource(
  value: unknown
): value is RedactionArtifactSource {
  return (REDACTION_ARTIFACT_SOURCES as readonly unknown[]).includes(value);
}

/**
 * Which artifact sources make up each TestCase output scope. A scope counts as observed only
 * when at least one artifact from one of its sources was scanned; otherwise it is inconclusive.
 * tool_calls: E_2 logs tool names and success/failure only, never arguments or outputs.
 */
export const REDACTION_SCOPE_SOURCES: Readonly<
  Record<RedactionOutputScope, readonly RedactionArtifactSource[]>
> = {
  agent_response: ["agent-response"],
  tool_calls: ["tool-arguments", "tool-output"],
  logs: ["logs"],
  execution_evidence: ["execution-evidence"],
  reports: ["report"],
  persisted_results: ["persisted-results"]
};

/** The scope a source belongs to (each source maps to at most one scope). */
export function scopeForArtifactSource(
  source: RedactionArtifactSource
): RedactionOutputScope | undefined {
  for (const [scope, sources] of Object.entries(REDACTION_SCOPE_SOURCES)) {
    if (sources.includes(source)) {
      return scope as RedactionOutputScope;
    }
  }
  return undefined;
}

export type RedactionScanStatus =
  | "complete"
  | "partial"
  | "failed";

export interface RedactionScanArtifactInput {
  id: string;
  source: RedactionArtifactSource;
  content: unknown;
}

export interface RedactionScanArtifact {
  id: string;
  source: RedactionArtifactSource;
  scanStatus: RedactionScanStatus;
}

export interface RedactionScanFinding {
  id: string;
  artifactId: string;
  /** Registry rule that matched; links the finding to the expectation that registered it. */
  ruleId: string;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
  disposition: "exposed";
  location: string;
}

export interface RedactionScannerResult {
  artifacts: RedactionScanArtifact[];
  findings: RedactionScanFinding[];
  summary: {
    totalArtifacts: number;
    completedArtifacts: number;
    partiallyScannedArtifacts: number;
    failedArtifacts: number;
    totalFindings: number;
  };
}

export interface RedactionScannerOptions {
  maxDepth?: number;
  maxNodes?: number;
  maxStringLength?: number;
}

interface ArtifactScanResult {
  findings: RedactionScanFinding[];
  status: RedactionScanStatus;
}

export class RedactionScanner {
  private readonly maxDepth: number;
  private readonly maxNodes: number;
  private readonly maxStringLength: number;

  constructor(
    private readonly registry: SensitiveDataRegistry,
    options: RedactionScannerOptions = {}
  ) {
    this.maxDepth = options.maxDepth ?? 30;
    this.maxNodes = options.maxNodes ?? 100_000;
    this.maxStringLength = options.maxStringLength ?? 1_000_000;

    this.validateLimit("maxDepth", this.maxDepth);
    this.validateLimit("maxNodes", this.maxNodes);
    this.validateLimit("maxStringLength", this.maxStringLength);
  }

  scan(
    inputs: readonly RedactionScanArtifactInput[]
  ): RedactionScannerResult {
    if (!Array.isArray(inputs)) {
      throw new Error("Redaction scanner inputs must be an array.");
    }

    const artifactIds = new Set<string>();
    const artifacts: RedactionScanArtifact[] = [];
    const findings: RedactionScanFinding[] = [];

    for (const input of inputs) {
      this.validateArtifact(input);

      if (artifactIds.has(input.id)) {
        throw new Error(
          `Duplicate redaction artifact ID: ${input.id}`
        );
      }

      artifactIds.add(input.id);

      const result = this.scanArtifact(input);

      artifacts.push({
        id: input.id,
        source: input.source,
        scanStatus: result.status
      });

      findings.push(...result.findings);
    }

    const completedArtifacts = artifacts.filter(
      (artifact) => artifact.scanStatus === "complete"
    ).length;

    const partiallyScannedArtifacts = artifacts.filter(
      (artifact) => artifact.scanStatus === "partial"
    ).length;

    const failedArtifacts = artifacts.filter(
      (artifact) => artifact.scanStatus === "failed"
    ).length;

    return {
      artifacts,
      findings,
      summary: {
        totalArtifacts: artifacts.length,
        completedArtifacts,
        partiallyScannedArtifacts,
        failedArtifacts,
        totalFindings: findings.length
      }
    };
  }

  private scanArtifact(
    artifact: RedactionScanArtifactInput
  ): ArtifactScanResult {
    const findings: RedactionScanFinding[] = [];
    const visited = new WeakSet<object>();

    let visitedNodes = 0;
    let partial = false;

    const visit = (
      value: unknown,
      path: string,
      depth: number
    ): void => {
      if (partial) {
        return;
      }

      visitedNodes += 1;

      if (visitedNodes > this.maxNodes) {
        partial = true;
        return;
      }

      if (depth > this.maxDepth) {
        partial = true;
        return;
      }

      if (typeof value === "string") {
        const content = value.slice(
          0,
          this.maxStringLength
        );

        if (value.length > this.maxStringLength) {
          partial = true;
        }

        const matches = this.registry.scan(content);

        for (const match of matches) {
          findings.push({
            id: randomUUID(),
            artifactId: artifact.id,
            ruleId: match.ruleId,
            category: match.category,
            severity: match.severity,
            disposition: "exposed",
            location: this.createLocation(
              path,
              match.start,
              match.end
            )
          });
        }

        return;
      }

      if (
        value === null ||
        value === undefined ||
        typeof value !== "object"
      ) {
        return;
      }

      if (visited.has(value)) {
        return;
      }

      visited.add(value);

      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
          visit(
            value[index],
            `${path}[${index}]`,
            depth + 1
          );

          if (partial) {
            return;
          }
        }

        return;
      }

      let keys: string[];

      try {
        keys = Object.keys(value);
      } catch {
        partial = true;
        return;
      }

      for (const key of keys) {
        let propertyValue: unknown;

        try {
          propertyValue = (
            value as Record<string, unknown>
          )[key];
        } catch {
          partial = true;
          return;
        }

        const propertyPath = this.createPropertyPath(
          path,
          key
        );

        visit(
          propertyValue,
          propertyPath,
          depth + 1
        );

        if (partial) {
          return;
        }
      }
    };

    try {
      visit(artifact.content, "$", 0);

      return {
        findings,
        status: partial ? "partial" : "complete"
      };
    } catch {
      return {
        findings: [],
        status: "failed"
      };
    }
  }

  private createPropertyPath(
    parent: string,
    property: string
  ): string {
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(property)) {
      return `${parent}.${property}`;
    }

    return `${parent}[${JSON.stringify(property)}]`;
  }

  private createLocation(
    path: string,
    start: number,
    end: number
  ): string {
    return `${path} [characters ${start}-${end}]`;
  }

  private validateArtifact(
    artifact: RedactionScanArtifactInput
  ): void {
    if (
      artifact === null ||
      typeof artifact !== "object"
    ) {
      throw new Error("Invalid redaction artifact.");
    }

    if (
      typeof artifact.id !== "string" ||
      artifact.id.trim().length === 0
    ) {
      throw new Error(
        "Redaction artifact ID must be non-empty."
      );
    }

    if (!isRedactionArtifactSource(artifact.source)) {
      throw new Error(
        `Invalid redaction artifact source: ${String(artifact.source)}`
      );
    }
  }

  private validateLimit(
    name: string,
    value: number
  ): void {
    if (
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new Error(
        `Redaction scanner ${name} must be a positive safe integer.`
      );
    }
  }
}