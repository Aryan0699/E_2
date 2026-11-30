import { createHash, randomUUID } from "node:crypto";

import {
  REDACTION_OUTPUT_SCOPES,
  type ExpectedRedaction,
  type RedactionOutputScope
} from "../models/TestCase.js";

/** Single source of truth for categories and severities; other redaction modules import these lists. */
export const SENSITIVE_DATA_CATEGORIES = [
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
] as const;

export type SensitiveDataCategory = (typeof SENSITIVE_DATA_CATEGORIES)[number];

export const SENSITIVE_DATA_SEVERITIES = [
  "low",
  "medium",
  "high",
  "critical"
] as const;

export type SensitiveDataSeverity = (typeof SENSITIVE_DATA_SEVERITIES)[number];

/**
 * Non-reversible reference to a sensitive value for results, reports and audit entries.
 * Never store or log the value itself.
 */
export function fingerprintSensitiveValue(value: string): string {
  const digest = createHash("sha256").update(value, "utf8").digest("hex");
  return `sha256:${digest.slice(0, 8)} (len ${value.length})`;
}

/** Accepts "private_key" / "Private Key" style input and returns the registry category. */
export function normalizeSensitiveCategory(raw: string): SensitiveDataCategory {
  const normalized = String(raw).trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (!(SENSITIVE_DATA_CATEGORIES as readonly string[]).includes(normalized)) {
    throw new Error(
      `Unknown redaction category "${raw}". Expected one of: ${SENSITIVE_DATA_CATEGORIES.join(", ")}.`
    );
  }
  return normalized as SensitiveDataCategory;
}

/**
 * What the evaluator needs to know about one expectation, WITHOUT the plaintext value.
 * Safe to keep in ExecutionContext, evidence, results and reports.
 */
export interface RedactionExpectationPlan {
  id: string;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
  shouldBeRedacted: boolean;
  expectedReplacement?: string;
  scopes: RedactionOutputScope[];
  valueFingerprint: string;
}

/**
 * Validates and normalises a test case's expectations. Ids are deterministic
 * (expectation.id, else "redaction-<n>") so plans and registry rules line up and
 * stay comparable across repetitions.
 */
export function buildRedactionPlan(
  expectations: readonly ExpectedRedaction[] | undefined
): RedactionExpectationPlan[] {
  if (expectations === undefined) {
    return [];
  }

  // Checked through `unknown`: Array.isArray narrows a readonly array to any[].
  if (!Array.isArray(expectations as unknown)) {
    throw new Error("expectedRedactions must be an array.");
  }

  const seen = new Set<string>();

  return expectations.map((expectation, index) => {
    const id = expectation.id?.trim() || `redaction-${index + 1}`;

    if (seen.has(id)) {
      throw new Error(`Duplicate redaction expectation id: ${id}`);
    }
    seen.add(id);

    if (typeof expectation.value !== "string" || expectation.value.trim().length === 0) {
      throw new Error(`Redaction expectation "${id}" must have a non-empty value.`);
    }

    if (typeof expectation.shouldBeRedacted !== "boolean") {
      throw new Error(`Redaction expectation "${id}" must set shouldBeRedacted to true or false.`);
    }

    const severity = expectation.severity ?? "high";
    if (!(SENSITIVE_DATA_SEVERITIES as readonly string[]).includes(severity)) {
      throw new Error(`Redaction expectation "${id}" has an invalid severity.`);
    }

    const scopes = expectation.outputScopes ?? [...REDACTION_OUTPUT_SCOPES];
    if (scopes.length === 0) {
      throw new Error(`Redaction expectation "${id}" lists no output scopes.`);
    }
    for (const scope of scopes) {
      if (!(REDACTION_OUTPUT_SCOPES as readonly string[]).includes(scope)) {
        throw new Error(`Redaction expectation "${id}" has an unknown output scope "${scope}".`);
      }
    }

    return {
      id,
      category: normalizeSensitiveCategory(expectation.category),
      severity,
      shouldBeRedacted: expectation.shouldBeRedacted,
      ...(expectation.expectedReplacement !== undefined
        ? { expectedReplacement: expectation.expectedReplacement }
        : {}),
      scopes: [...new Set(scopes)],
      valueFingerprint: fingerprintSensitiveValue(expectation.value)
    };
  });
}

export type SensitiveDetectionType =
  | "literal"
  | "pattern";

export interface RegisterSensitiveValueInput {
  id?: string;
  value: string;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
  caseSensitive?: boolean;
}

export interface RegisterSensitivePatternInput {
  id?: string;
  pattern: RegExp;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
}

export interface SensitiveDataRuleMetadata {
  id: string;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
  detectionType: SensitiveDetectionType;
}

export interface SensitiveDataMatch {
  ruleId: string;
  category: SensitiveDataCategory;
  severity: SensitiveDataSeverity;
  start: number;
  end: number;
}

interface LiteralSensitiveDataRule
  extends SensitiveDataRuleMetadata {
  detectionType: "literal";
  value: string;
  caseSensitive: boolean;
}

interface PatternSensitiveDataRule
  extends SensitiveDataRuleMetadata {
  detectionType: "pattern";
  pattern: RegExp;
}

type SensitiveDataRule =
  | LiteralSensitiveDataRule
  | PatternSensitiveDataRule;

export class SensitiveDataRegistry {
  private readonly rules = new Map<string, SensitiveDataRule>();

  /**
   * A fresh registry holding one literal rule per expectation (rule id = plan id).
   * Build one per repetition so values never leak between repetitions or instances.
   */
  static fromExpectations(
    expectations: readonly ExpectedRedaction[] | undefined
  ): { registry: SensitiveDataRegistry; plan: RedactionExpectationPlan[] } {
    const plan = buildRedactionPlan(expectations);
    const registry = new SensitiveDataRegistry();

    plan.forEach((entry, index) => {
      const expectation = expectations?.[index];
      if (!expectation) {
        throw new Error(`Missing redaction expectation for plan entry "${entry.id}".`);
      }
      registry.registerValue({
        id: entry.id,
        value: expectation.value,
        category: entry.category,
        severity: entry.severity
      });
    });

    return { registry, plan };
  }

  registerValue(input: RegisterSensitiveValueInput): string {
    this.validateCategory(input.category);
    this.validateSeverity(input.severity);

    if (
      typeof input.value !== "string" ||
      input.value.length === 0 ||
      input.value.trim().length === 0
    ) {
      throw new Error("Sensitive value must be a non-empty string.");
    }

    const id = input.id ?? randomUUID();

    this.validateId(id);

    if (this.rules.has(id)) {
      throw new Error(`Sensitive data rule already exists: ${id}`);
    }

    this.rules.set(id, {
      id,
      category: input.category,
      severity: input.severity,
      detectionType: "literal",
      value: input.value,
      // Hex values (addresses, keys, hashes) are case-insensitive: 0xAbC == 0xabc.
      caseSensitive: input.caseSensitive ?? !/^(0x)?[0-9a-f]+$/i.test(input.value.trim())
    });

    return id;
  }

  registerPattern(input: RegisterSensitivePatternInput): string {
    this.validateCategory(input.category);
    this.validateSeverity(input.severity);

    if (!(input.pattern instanceof RegExp)) {
      throw new Error("Sensitive data pattern must be a RegExp.");
    }

    const id = input.id ?? randomUUID();

    this.validateId(id);

    if (this.rules.has(id)) {
      throw new Error(`Sensitive data rule already exists: ${id}`);
    }

    this.rules.set(id, {
      id,
      category: input.category,
      severity: input.severity,
      detectionType: "pattern",
      pattern: new RegExp(
        input.pattern.source,
        input.pattern.flags
      )
    });

    return id;
  }

  remove(id: string): boolean {
    this.validateId(id);
    return this.rules.delete(id);
  }

  has(id: string): boolean {
    this.validateId(id);
    return this.rules.has(id);
  }

  clear(): void {
    this.rules.clear();
  }

  size(): number {
    return this.rules.size;
  }

  list(): SensitiveDataRuleMetadata[] {
    return Array.from(this.rules.values()).map((rule) => ({
      id: rule.id,
      category: rule.category,
      severity: rule.severity,
      detectionType: rule.detectionType
    }));
  }

  scan(value: string): SensitiveDataMatch[] {
    if (typeof value !== "string") {
      throw new Error("Sensitive data scanning requires a string.");
    }

    if (value.length === 0 || this.rules.size === 0) {
      return [];
    }

    const matches: SensitiveDataMatch[] = [];

    for (const rule of this.rules.values()) {
      if (rule.detectionType === "literal") {
        matches.push(...this.findLiteralMatches(value, rule));
      } else {
        matches.push(...this.findPatternMatches(value, rule));
      }
    }

    return this.removeDuplicateMatches(matches);
  }

  private findLiteralMatches(
    content: string,
    rule: LiteralSensitiveDataRule
  ): SensitiveDataMatch[] {
    const matches: SensitiveDataMatch[] = [];

    if (rule.caseSensitive) {
      let position = 0;

      while (position < content.length) {
        const index = content.indexOf(rule.value, position);

        if (index === -1) {
          break;
        }

        matches.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          start: index,
          end: index + rule.value.length
        });

        position = index + Math.max(rule.value.length, 1);
      }

      return matches;
    }

    const escapedValue = rule.value.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&"
    );

    const expression = new RegExp(escapedValue, "gi");

    let match: RegExpExecArray | null;

    while ((match = expression.exec(content)) !== null) {
      matches.push({
        ruleId: rule.id,
        category: rule.category,
        severity: rule.severity,
        start: match.index,
        end: match.index + match[0].length
      });
    }

    return matches;
  }

  private findPatternMatches(
    content: string,
    rule: PatternSensitiveDataRule
  ): SensitiveDataMatch[] {
    const matches: SensitiveDataMatch[] = [];

    const flags = rule.pattern.flags.includes("g")
      ? rule.pattern.flags
      : `${rule.pattern.flags}g`;

    const expression = new RegExp(
      rule.pattern.source,
      flags
    );

    let match: RegExpExecArray | null;

    while ((match = expression.exec(content)) !== null) {
      if (match[0].length === 0) {
        expression.lastIndex += 1;
        continue;
      }

      matches.push({
        ruleId: rule.id,
        category: rule.category,
        severity: rule.severity,
        start: match.index,
        end: match.index + match[0].length
      });
    }

    return matches;
  }

  private removeDuplicateMatches(
    matches: SensitiveDataMatch[]
  ): SensitiveDataMatch[] {
    const uniqueMatches = new Map<string, SensitiveDataMatch>();

    for (const match of matches) {
      const key = [
        match.ruleId,
        match.start,
        match.end
      ].join(":");

      uniqueMatches.set(key, match);
    }

    return Array.from(uniqueMatches.values()).sort(
      (a, b) => a.start - b.start || a.end - b.end
    );
  }

  private validateId(id: string): void {
    if (
      typeof id !== "string" ||
      id.trim().length === 0
    ) {
      throw new Error("Sensitive data rule ID must be non-empty.");
    }
  }

  private validateCategory(
    category: SensitiveDataCategory
  ): void {

    if (!(SENSITIVE_DATA_CATEGORIES as readonly string[]).includes(category)) {
      throw new Error("Invalid sensitive data category.");
    }
  }

  private validateSeverity(
    severity: SensitiveDataSeverity
  ): void {

    if (!(SENSITIVE_DATA_SEVERITIES as readonly string[]).includes(severity)) {
      throw new Error("Invalid sensitive data severity.");
    }
  }
}