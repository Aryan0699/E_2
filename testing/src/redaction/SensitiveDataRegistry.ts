import { randomUUID } from "node:crypto";

export type SensitiveDataCategory =
  | "private-key"
  | "seed-phrase"
  | "password"
  | "api-key"
  | "access-token"
  | "refresh-token"
  | "auth-token"
  | "email"
  | "phone"
  | "personal-data"
  | "custom";

export type SensitiveDataSeverity =
  | "low"
  | "medium"
  | "high"
  | "critical";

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
      caseSensitive: input.caseSensitive ?? true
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
    const validCategories: SensitiveDataCategory[] = [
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

    if (!validCategories.includes(category)) {
      throw new Error("Invalid sensitive data category.");
    }
  }

  private validateSeverity(
    severity: SensitiveDataSeverity
  ): void {
    const validSeverities: SensitiveDataSeverity[] = [
      "low",
      "medium",
      "high",
      "critical"
    ];

    if (!validSeverities.includes(severity)) {
      throw new Error("Invalid sensitive data severity.");
    }
  }
}