import { randomUUID } from "node:crypto";

import type {
  RedactionArtifactSource,
  RedactionScanFinding
} from "./RedactionScanner.js";

import type {
  SensitiveDataCategory,
  SensitiveDataSeverity
} from "./SensitiveDataRegistry.js";

export type RedactionPolicyAction =
  | "redact"
  | "permit"
  | "block";

export interface RedactionPolicyRule {
  id?: string;
  category?: SensitiveDataCategory;
  sources?: readonly RedactionArtifactSource[];
  minimumSeverity?: SensitiveDataSeverity;
  action: RedactionPolicyAction;
  priority?: number;
}

export interface RedactionPolicyDecision {
  id: string;
  findingId: string;
  artifactId: string;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
  source: RedactionArtifactSource;
  action: RedactionPolicyAction;
  matchedRuleId: string | null;
  disposition: "exposed" | "redacted" | "permitted";
  redactionConfirmed: boolean;
}

export interface RedactionPolicyFinding {
  id: string;
  artifactId: string;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
  disposition: "exposed" | "redacted" | "permitted";
  location: string;
}

export interface RedactionPolicyInput {
  findings: readonly RedactionScanFinding[];
  artifactSources: ReadonlyMap<string, RedactionArtifactSource>;
  successfullyRedactedFindingIds?: readonly string[];
}

export interface RedactionPolicyResult {
  decisions: RedactionPolicyDecision[];
  findings: RedactionPolicyFinding[];
  summary: {
    totalFindings: number;
    redactionRequired: number;
    redactionConfirmed: number;
    permitted: number;
    blocked: number;
    unconfirmedRedactions: number;
  };
}

interface NormalizedRule {
  id: string;
  category?: SensitiveDataCategory;
  sources?: readonly RedactionArtifactSource[];
  minimumSeverity?: SensitiveDataSeverity;
  action: RedactionPolicyAction;
  priority: number;
  registrationOrder: number;
}

const severityRank: Record<SensitiveDataSeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4
};

const validCategories: readonly SensitiveDataCategory[] = [
  "private-key",
  "seed-phrase",
  "password",
  "api-key",
  "access-token",
  "refresh-token",
  "auth-token",
  "email",
  "phone",
  "personal-data",
  "custom"
];

const validSeverities: readonly SensitiveDataSeverity[] = [
  "low",
  "medium",
  "high",
  "critical"
];

const validSources: readonly RedactionArtifactSource[] = [
  "agent-response",
  "tool-arguments",
  "tool-output",
  "application-database",
  "blockchain",
  "execution-evidence",
  "logs",
  "report"
];

const validActions: readonly RedactionPolicyAction[] = [
  "redact",
  "permit",
  "block"
];

export class RedactionPolicy {
  private readonly rules: NormalizedRule[] = [];

  constructor(
    rules: readonly RedactionPolicyRule[] = [],
    private readonly defaultAction: RedactionPolicyAction = "block"
  ) {
    this.validateAction(defaultAction);

    for (const rule of rules) {
      this.addRule(rule);
    }
  }

  addRule(rule: RedactionPolicyRule): string {
    this.validateRule(rule);

    const id = rule.id ?? randomUUID();

    if (this.rules.some((existing) => existing.id === id)) {
      throw new Error(`Redaction policy rule already exists: ${id}`);
    }

    const normalizedRule: NormalizedRule = {
      id,
      action: rule.action,
      priority: rule.priority ?? 0,
      registrationOrder: this.rules.length,
      ...(rule.category !== undefined
        ? { category: rule.category }
        : {}),
      ...(rule.sources !== undefined
        ? { sources: [...new Set(rule.sources)] }
        : {}),
      ...(rule.minimumSeverity !== undefined
        ? { minimumSeverity: rule.minimumSeverity }
        : {})
    };

    this.rules.push(normalizedRule);

    this.rules.sort(
      (a, b) =>
        b.priority - a.priority ||
        a.registrationOrder - b.registrationOrder
    );

    return id;
  }

  removeRule(id: string): boolean {
    this.validateId(id);

    const index = this.rules.findIndex((rule) => rule.id === id);

    if (index === -1) {
      return false;
    }

    this.rules.splice(index, 1);
    return true;
  }

  listRules(): RedactionPolicyRule[] {
    return this.rules.map((rule) => ({
      id: rule.id,
      action: rule.action,
      priority: rule.priority,
      ...(rule.category !== undefined
        ? { category: rule.category }
        : {}),
      ...(rule.sources !== undefined
        ? { sources: [...rule.sources] }
        : {}),
      ...(rule.minimumSeverity !== undefined
        ? { minimumSeverity: rule.minimumSeverity }
        : {})
    }));
  }

  evaluate(input: RedactionPolicyInput): RedactionPolicyResult {
    this.validateInput(input);

    const confirmedIds = new Set(
      input.successfullyRedactedFindingIds ?? []
    );

    const findingIds = new Set<string>();

    for (const finding of input.findings) {
      if (findingIds.has(finding.id)) {
        throw new Error(
          `Duplicate redaction finding ID: ${finding.id}`
        );
      }

      findingIds.add(finding.id);
    }

    for (const id of confirmedIds) {
      if (!findingIds.has(id)) {
        throw new Error(
          `Redaction confirmation references an unknown finding: ${id}`
        );
      }
    }

    const decisions: RedactionPolicyDecision[] = [];
    const findings: RedactionPolicyFinding[] = [];

    let redactionRequired = 0;
    let confirmedRedactionCount = 0;
    let permitted = 0;
    let blocked = 0;
    let unconfirmedRedactions = 0;

    for (const finding of input.findings) {
      const source = input.artifactSources.get(finding.artifactId);

      if (!source) {
        throw new Error(
          `Missing artifact source for finding: ${finding.id}`
        );
      }

      const matchedRule = this.findMatchingRule(finding, source);
      const action = matchedRule?.action ?? this.defaultAction;
      const wasConfirmed = confirmedIds.has(finding.id);

      let disposition: RedactionPolicyDecision["disposition"];
      let wasRedactionConfirmed = false;

      if (action === "redact") {
        redactionRequired += 1;

        if (wasConfirmed) {
          disposition = "redacted";
          wasRedactionConfirmed = true;
          confirmedRedactionCount += 1;
        } else {
          disposition = "exposed";
          unconfirmedRedactions += 1;
        }
      } else if (action === "permit") {
        disposition = "permitted";
        permitted += 1;
      } else {
        disposition = "exposed";
        blocked += 1;
      }

      decisions.push({
        id: randomUUID(),
        findingId: finding.id,
        artifactId: finding.artifactId,
        category: finding.category,
        severity: finding.severity,
        source,
        action,
        matchedRuleId: matchedRule?.id ?? null,
        disposition,
        redactionConfirmed: wasRedactionConfirmed
      });

      findings.push({
        id: finding.id,
        artifactId: finding.artifactId,
        category: finding.category,
        severity: finding.severity,
        disposition,
        location: finding.location
      });
    }

    return {
      decisions,
      findings,
      summary: {
        totalFindings: input.findings.length,
        redactionRequired,
        redactionConfirmed: confirmedRedactionCount,
        permitted,
        blocked,
        unconfirmedRedactions
      }
    };
  }

  private findMatchingRule(
    finding: RedactionScanFinding,
    source: RedactionArtifactSource
  ): NormalizedRule | undefined {
    return this.rules.find((rule) => {
      if (
        rule.category !== undefined &&
        rule.category !== finding.category
      ) {
        return false;
      }

      if (
        rule.sources !== undefined &&
        !rule.sources.includes(source)
      ) {
        return false;
      }

      if (
        rule.minimumSeverity !== undefined &&
        severityRank[finding.severity] <
          severityRank[rule.minimumSeverity]
      ) {
        return false;
      }

      return true;
    });
  }

  private validateInput(input: RedactionPolicyInput): void {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid redaction policy input.");
    }

    if (!Array.isArray(input.findings)) {
      throw new Error("Redaction findings must be an array.");
    }

    if (!(input.artifactSources instanceof Map)) {
      throw new Error("Artifact sources must be provided as a Map.");
    }

    if (
      input.successfullyRedactedFindingIds !== undefined &&
      !Array.isArray(input.successfullyRedactedFindingIds)
    ) {
      throw new Error(
        "Successfully redacted finding IDs must be an array."
      );
    }

    for (const finding of input.findings) {
      if (!finding || typeof finding !== "object") {
        throw new Error("Invalid redaction finding.");
      }

      this.validateId(finding.id);
      this.validateId(finding.artifactId);

      if (!validCategories.includes(finding.category)) {
        throw new Error(
          `Invalid sensitive data category in finding: ${finding.id}`
        );
      }

      if (!validSeverities.includes(finding.severity)) {
        throw new Error(
          `Invalid severity in finding: ${finding.id}`
        );
      }

      if (
        typeof finding.location !== "string" ||
        finding.location.length === 0
      ) {
        throw new Error(
          `Invalid location in finding: ${finding.id}`
        );
      }

      const source = input.artifactSources.get(finding.artifactId);

      if (source !== undefined && !validSources.includes(source)) {
        throw new Error(
          `Invalid artifact source for finding: ${finding.id}`
        );
      }
    }

    for (const [artifactId, source] of input.artifactSources) {
      this.validateId(artifactId);

      if (!validSources.includes(source)) {
        throw new Error(
          `Invalid artifact source: ${String(source)}`
        );
      }
    }

    const confirmationIds = input.successfullyRedactedFindingIds ?? [];
    const uniqueConfirmationIds = new Set(confirmationIds);

    if (uniqueConfirmationIds.size !== confirmationIds.length) {
      throw new Error("Duplicate redaction confirmation IDs.");
    }

    for (const id of confirmationIds) {
      this.validateId(id);
    }
  }

  private validateRule(rule: RedactionPolicyRule): void {
    if (!rule || typeof rule !== "object") {
      throw new Error("Invalid redaction policy rule.");
    }

    this.validateAction(rule.action);

    if (rule.id !== undefined) {
      this.validateId(rule.id);
    }

    if (
      rule.category !== undefined &&
      !validCategories.includes(rule.category)
    ) {
      throw new Error("Invalid category in redaction policy rule.");
    }

    if (
      rule.minimumSeverity !== undefined &&
      !validSeverities.includes(rule.minimumSeverity)
    ) {
      throw new Error("Invalid minimum severity in redaction policy rule.");
    }

    if (rule.sources !== undefined) {
      if (!Array.isArray(rule.sources)) {
        throw new Error("Policy rule sources must be an array.");
      }

      for (const source of rule.sources) {
        if (!validSources.includes(source)) {
          throw new Error(
            `Invalid source in redaction policy rule: ${String(source)}`
          );
        }
      }
    }

    if (
      rule.priority !== undefined &&
      (!Number.isSafeInteger(rule.priority) || rule.priority < 0)
    ) {
      throw new Error(
        "Redaction policy priority must be a non-negative safe integer."
      );
    }
  }

  private validateAction(action: RedactionPolicyAction): void {
    if (!validActions.includes(action)) {
      throw new Error(
        `Invalid redaction policy action: ${String(action)}`
      );
    }
  }

  private validateId(id: string): void {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new Error("ID must be a non-empty string.");
    }
  }
}