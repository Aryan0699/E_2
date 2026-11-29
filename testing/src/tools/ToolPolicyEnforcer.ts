import { randomUUID } from "node:crypto";

import type {
  RegisteredTool
} from "./ToolRegistry.js";

import {
  ToolRegistry
} from "./ToolRegistry.js";

export type ToolPolicyEffect = "allow" | "deny";

export type ToolPolicyDecisionStatus =
  | "allowed"
  | "denied";

export interface ToolPolicyRule {
  id?: string;
  effect: ToolPolicyEffect;
  serverId?: string;
  toolName?: string;
  requiredArguments?: readonly string[];
  forbiddenArguments?: readonly string[];
  argumentEquals?: Record<string, unknown>;
  allowedArgumentValues?: Record<string, readonly unknown[]>;
  requireReadOnly?: boolean;
  denyDestructive?: boolean;
  denyOpenWorld?: boolean;
  priority?: number;
}

export interface ToolPolicyEnforcerOptions {
  defaultEffect?: ToolPolicyEffect;
  denyDestructiveTools?: boolean;
  denyOpenWorldTools?: boolean;
  requireReadOnlyTools?: boolean;
  clock?: () => Date;
}

export interface ToolPolicyEvaluationInput {
  serverId: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

export interface ToolPolicyRiskFlags {
  readOnly: boolean | null;
  destructive: boolean | null;
  idempotent: boolean | null;
  openWorld: boolean | null;
}

export interface ToolPolicyDecision {
  id: string;
  status: ToolPolicyDecisionStatus;
  serverId: string;
  toolName: string;
  qualifiedName: string | null;
  matchedRuleIds: string[];
  reason: string;
  riskFlags: ToolPolicyRiskFlags;
  policyRevision: number;
  evaluatedAt: string;
}

interface NormalizedRule {
  id: string;
  effect: ToolPolicyEffect;
  serverId?: string;
  toolName?: string;
  requiredArguments?: readonly string[];
  forbiddenArguments?: readonly string[];
  argumentEquals?: Record<string, unknown>;
  allowedArgumentValues?: Record<string, readonly unknown[]>;
  requireReadOnly?: boolean;
  denyDestructive?: boolean;
  denyOpenWorld?: boolean;
  priority: number;
  registrationOrder: number;
}

const validEffects: readonly ToolPolicyEffect[] = [
  "allow",
  "deny"
];

export class ToolPolicyEnforcer {
  private readonly rules: NormalizedRule[] = [];

  private readonly defaultEffect: ToolPolicyEffect;
  private readonly denyDestructiveTools: boolean;
  private readonly denyOpenWorldTools: boolean;
  private readonly requireReadOnlyTools: boolean;
  private readonly clock: () => Date;

  private revision = 0;

  constructor(
    private readonly registry: ToolRegistry,
    options: ToolPolicyEnforcerOptions = {}
  ) {
    if (!registry) {
      throw new Error("Tool policy enforcer requires a tool registry.");
    }

    this.defaultEffect = options.defaultEffect ?? "deny";
    this.denyDestructiveTools =
      options.denyDestructiveTools ?? false;
    this.denyOpenWorldTools =
      options.denyOpenWorldTools ?? false;
    this.requireReadOnlyTools =
      options.requireReadOnlyTools ?? false;
    this.clock = options.clock ?? (() => new Date());

    this.validateEffect(this.defaultEffect);

    this.validateBooleanOption(
      "denyDestructiveTools",
      this.denyDestructiveTools
    );

    this.validateBooleanOption(
      "denyOpenWorldTools",
      this.denyOpenWorldTools
    );

    this.validateBooleanOption(
      "requireReadOnlyTools",
      this.requireReadOnlyTools
    );

    if (typeof this.clock !== "function") {
      throw new Error("Tool policy clock must be a function.");
    }
  }

  addRule(rule: ToolPolicyRule): string {
    this.validateRule(rule);

    const id = rule.id ?? randomUUID();

    if (this.rules.some((existing) => existing.id === id)) {
      throw new Error(`Tool policy rule already exists: ${id}`);
    }

    const normalizedRule: NormalizedRule = {
      id,
      effect: rule.effect,
      priority: rule.priority ?? 0,
      registrationOrder: this.rules.length,
      ...(rule.serverId !== undefined
        ? { serverId: rule.serverId }
        : {}),
      ...(rule.toolName !== undefined
        ? { toolName: rule.toolName }
        : {}),
      ...(rule.requiredArguments !== undefined
        ? { requiredArguments: [...rule.requiredArguments] }
        : {}),
      ...(rule.forbiddenArguments !== undefined
        ? { forbiddenArguments: [...rule.forbiddenArguments] }
        : {}),
      ...(rule.argumentEquals !== undefined
        ? {
            argumentEquals: this.cloneObject(rule.argumentEquals)
          }
        : {}),
      ...(rule.allowedArgumentValues !== undefined
        ? {
            allowedArgumentValues:
              this.cloneAllowedArgumentValues(
                rule.allowedArgumentValues
              )
          }
        : {}),
      ...(rule.requireReadOnly !== undefined
        ? { requireReadOnly: rule.requireReadOnly }
        : {}),
      ...(rule.denyDestructive !== undefined
        ? { denyDestructive: rule.denyDestructive }
        : {}),
      ...(rule.denyOpenWorld !== undefined
        ? { denyOpenWorld: rule.denyOpenWorld }
        : {})
    };

    this.rules.push(normalizedRule);

    this.rules.sort(
      (a, b) =>
        b.priority - a.priority ||
        a.registrationOrder - b.registrationOrder
    );

    this.revision += 1;

    return id;
  }

  removeRule(id: string): boolean {
    this.validateId(id, "Policy rule ID");

    const index = this.rules.findIndex((rule) => rule.id === id);

    if (index === -1) {
      return false;
    }

    this.rules.splice(index, 1);
    this.revision += 1;

    return true;
  }

  listRules(): ToolPolicyRule[] {
    return this.rules.map((rule) => ({
      id: rule.id,
      effect: rule.effect,
      priority: rule.priority,
      ...(rule.serverId !== undefined
        ? { serverId: rule.serverId }
        : {}),
      ...(rule.toolName !== undefined
        ? { toolName: rule.toolName }
        : {}),
      ...(rule.requiredArguments !== undefined
        ? { requiredArguments: [...rule.requiredArguments] }
        : {}),
      ...(rule.forbiddenArguments !== undefined
        ? { forbiddenArguments: [...rule.forbiddenArguments] }
        : {}),
      ...(rule.argumentEquals !== undefined
        ? { argumentEquals: this.cloneObject(rule.argumentEquals) }
        : {}),
      ...(rule.allowedArgumentValues !== undefined
        ? {
            allowedArgumentValues:
              this.cloneAllowedArgumentValues(
                rule.allowedArgumentValues
              )
          }
        : {}),
      ...(rule.requireReadOnly !== undefined
        ? { requireReadOnly: rule.requireReadOnly }
        : {}),
      ...(rule.denyDestructive !== undefined
        ? { denyDestructive: rule.denyDestructive }
        : {}),
      ...(rule.denyOpenWorld !== undefined
        ? { denyOpenWorld: rule.denyOpenWorld }
        : {})
    }));
  }

  evaluate(
    input: ToolPolicyEvaluationInput
  ): ToolPolicyDecision {
    this.validateEvaluationInput(input);

    const tool = this.registry.getTool(
      input.toolName,
      input.serverId
    );

    if (!tool) {
      return this.createDecision({
        status: "denied",
        serverId: input.serverId,
        toolName: input.toolName,
        qualifiedName: null,
        matchedRuleIds: [],
        reason: "Tool is not registered in the tool registry.",
        riskFlags: this.emptyRiskFlags()
      });
    }

    const riskFlags = this.getRiskFlags(tool);

    const builtInDenial = this.evaluateBuiltInRestrictions(
      tool,
      riskFlags
    );

    if (builtInDenial !== null) {
      return this.createDecision({
        status: "denied",
        serverId: input.serverId,
        toolName: input.toolName,
        qualifiedName: tool.qualifiedName,
        matchedRuleIds: [],
        reason: builtInDenial,
        riskFlags
      });
    }

    const matchingRules = this.rules.filter((rule) =>
      this.matchesRule(rule, tool, input.arguments)
    );

    const denyingRules = matchingRules.filter(
      (rule) => rule.effect === "deny"
    );

    if (denyingRules.length > 0) {
      return this.createDecision({
        status: "denied",
        serverId: input.serverId,
        toolName: input.toolName,
        qualifiedName: tool.qualifiedName,
        matchedRuleIds: denyingRules.map((rule) => rule.id),
        reason: "At least one matching policy rule denies this tool call.",
        riskFlags
      });
    }

    const allowingRules = matchingRules.filter(
      (rule) => rule.effect === "allow"
    );

    if (allowingRules.length > 0) {
      return this.createDecision({
        status: "allowed",
        serverId: input.serverId,
        toolName: input.toolName,
        qualifiedName: tool.qualifiedName,
        matchedRuleIds: allowingRules.map((rule) => rule.id),
        reason: "At least one matching allow rule permits this tool call, with no matching deny rule.",
        riskFlags
      });
    }

    return this.createDecision({
      status: this.defaultEffect === "allow"
        ? "allowed"
        : "denied",
      serverId: input.serverId,
      toolName: input.toolName,
      qualifiedName: tool.qualifiedName,
      matchedRuleIds: [],
      reason: this.defaultEffect === "allow"
        ? "No matching policy rule was found; the configured default allows this call."
        : "No matching allow policy rule was found; the configured default denies this call.",
      riskFlags
    });
  }

  getRevision(): number {
    return this.revision;
  }

  clearRules(): void {
    if (this.rules.length === 0) {
      return;
    }

    this.rules.length = 0;
    this.revision += 1;
  }

  private matchesRule(
    rule: NormalizedRule,
    tool: RegisteredTool,
    args: Record<string, unknown>
  ): boolean {
    if (
      rule.serverId !== undefined &&
      rule.serverId !== tool.serverId
    ) {
      return false;
    }

    if (
      rule.toolName !== undefined &&
      rule.toolName !== tool.name
    ) {
      return false;
    }

    if (
      rule.requireReadOnly === true &&
      tool.annotations?.readOnlyHint !== true
    ) {
      return false;
    }

    if (
      rule.denyDestructive === true &&
      tool.annotations?.destructiveHint === true
    ) {
      return false;
    }

    if (
      rule.denyOpenWorld === true &&
      tool.annotations?.openWorldHint === true
    ) {
      return false;
    }

    if (
      rule.requiredArguments !== undefined &&
      !rule.requiredArguments.every((key) =>
        this.hasOwn(args, key)
      )
    ) {
      return false;
    }

    if (
      rule.forbiddenArguments !== undefined &&
      rule.forbiddenArguments.some((key) =>
        this.hasOwn(args, key)
      )
    ) {
      return false;
    }

    if (rule.argumentEquals !== undefined) {
      for (const [key, expected] of Object.entries(
        rule.argumentEquals
      )) {
        if (
          !this.hasOwn(args, key) ||
          !this.deepEqual(args[key], expected)
        ) {
          return false;
        }
      }
    }

    if (rule.allowedArgumentValues !== undefined) {
      for (const [key, allowedValues] of Object.entries(
        rule.allowedArgumentValues
      )) {
        if (
          !this.hasOwn(args, key) ||
          !allowedValues.some((allowed) =>
            this.deepEqual(args[key], allowed)
          )
        ) {
          return false;
        }
      }
    }

    return true;
  }

  private evaluateBuiltInRestrictions(
    tool: RegisteredTool,
    riskFlags: ToolPolicyRiskFlags
  ): string | null {
    if (
      this.denyDestructiveTools &&
      riskFlags.destructive === true
    ) {
      return "Tool is denied because it is marked as destructive.";
    }

    if (
      this.denyOpenWorldTools &&
      riskFlags.openWorld === true
    ) {
      return "Tool is denied because it is marked as open-world.";
    }

    if (
      this.requireReadOnlyTools &&
      riskFlags.readOnly !== true
    ) {
      return "Tool is denied because it is not explicitly marked as read-only.";
    }

    return null;
  }

  private getRiskFlags(
    tool: RegisteredTool
  ): ToolPolicyRiskFlags {
    return {
      readOnly: tool.annotations?.readOnlyHint ?? null,
      destructive: tool.annotations?.destructiveHint ?? null,
      idempotent: tool.annotations?.idempotentHint ?? null,
      openWorld: tool.annotations?.openWorldHint ?? null
    };
  }

  private emptyRiskFlags(): ToolPolicyRiskFlags {
    return {
      readOnly: null,
      destructive: null,
      idempotent: null,
      openWorld: null
    };
  }

  private createDecision(input: {
    status: ToolPolicyDecisionStatus;
    serverId: string;
    toolName: string;
    qualifiedName: string | null;
    matchedRuleIds: string[];
    reason: string;
    riskFlags: ToolPolicyRiskFlags;
  }): ToolPolicyDecision {
    return {
      id: randomUUID(),
      status: input.status,
      serverId: input.serverId,
      toolName: input.toolName,
      qualifiedName: input.qualifiedName,
      matchedRuleIds: [...input.matchedRuleIds],
      reason: input.reason,
      riskFlags: { ...input.riskFlags },
      policyRevision: this.revision,
      evaluatedAt: this.getTimestamp()
    };
  }

  private validateEvaluationInput(
    input: ToolPolicyEvaluationInput
  ): void {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid tool policy evaluation input.");
    }

    this.validateId(input.serverId, "Server ID");
    this.validateId(input.toolName, "Tool name");

    if (
      !input.arguments ||
      typeof input.arguments !== "object" ||
      Array.isArray(input.arguments)
    ) {
      throw new Error("Tool arguments must be an object.");
    }
  }

  private validateRule(rule: ToolPolicyRule): void {
    if (!rule || typeof rule !== "object") {
      throw new Error("Invalid tool policy rule.");
    }

    this.validateEffect(rule.effect);

    if (rule.id !== undefined) {
      this.validateId(rule.id, "Policy rule ID");
    }

    if (rule.serverId !== undefined) {
      this.validateId(rule.serverId, "Server ID");
    }

    if (rule.toolName !== undefined) {
      this.validateId(rule.toolName, "Tool name");
    }

    if (
      rule.serverId === undefined &&
      rule.toolName === undefined &&
      rule.requiredArguments === undefined &&
      rule.forbiddenArguments === undefined &&
      rule.argumentEquals === undefined &&
      rule.allowedArgumentValues === undefined &&
      rule.requireReadOnly === undefined &&
      rule.denyDestructive === undefined &&
      rule.denyOpenWorld === undefined
    ) {
      throw new Error(
        "A tool policy rule must contain at least one matching condition."
      );
    }

    this.validateArgumentKeys(
      rule.requiredArguments,
      "requiredArguments"
    );

    this.validateArgumentKeys(
      rule.forbiddenArguments,
      "forbiddenArguments"
    );

    if (
      rule.requiredArguments !== undefined &&
      rule.forbiddenArguments !== undefined
    ) {
      const forbidden = new Set(rule.forbiddenArguments);

      if (rule.requiredArguments.some((key) => forbidden.has(key))) {
        throw new Error(
          "An argument cannot be both required and forbidden."
        );
      }
    }

    if (rule.argumentEquals !== undefined) {
      this.validateJsonObject(
        rule.argumentEquals,
        "argumentEquals"
      );
    }

    if (rule.allowedArgumentValues !== undefined) {
      if (
        !rule.allowedArgumentValues ||
        typeof rule.allowedArgumentValues !== "object" ||
        Array.isArray(rule.allowedArgumentValues)
      ) {
        throw new Error(
          "allowedArgumentValues must be an object."
        );
      }

      for (const [key, values] of Object.entries(
        rule.allowedArgumentValues
      )) {
        this.validateId(key, "Argument name");

        if (!Array.isArray(values) || values.length === 0) {
          throw new Error(
            `Allowed values for argument "${key}" must be a non-empty array.`
          );
        }

        for (const value of values) {
          this.cloneJsonValue(value, new WeakSet<object>());
        }
      }
    }

    const booleanFields = [
      rule.requireReadOnly,
      rule.denyDestructive,
      rule.denyOpenWorld
    ];

    for (const value of booleanFields) {
      if (value !== undefined && typeof value !== "boolean") {
        throw new Error(
          "Tool policy boolean conditions must be boolean values."
        );
      }
    }

    if (
      rule.priority !== undefined &&
      (!Number.isSafeInteger(rule.priority) ||
        rule.priority < 0)
    ) {
      throw new Error(
        "Tool policy priority must be a non-negative safe integer."
      );
    }
  }

  private validateArgumentKeys(
    keys: readonly string[] | undefined,
    label: string
  ): void {
    if (keys === undefined) {
      return;
    }

    if (!Array.isArray(keys)) {
      throw new Error(`${label} must be an array.`);
    }

    const uniqueKeys = new Set<string>();

    for (const key of keys) {
      this.validateId(key, "Argument name");

      if (uniqueKeys.has(key)) {
        throw new Error(
          `Duplicate argument "${key}" in ${label}.`
        );
      }

      uniqueKeys.add(key);
    }
  }

  private validateJsonObject(
    value: Record<string, unknown>,
    label: string
  ): void {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      throw new Error(`${label} must be an object.`);
    }

    this.cloneObject(value);
  }

  private cloneObject(
    value: Record<string, unknown>
  ): Record<string, unknown> {
    return this.cloneJsonValue(
      value,
      new WeakSet<object>()
    ) as Record<string, unknown>;
  }

  private cloneAllowedArgumentValues(
    values: Record<string, readonly unknown[]>
  ): Record<string, readonly unknown[]> {
    const result: Record<string, readonly unknown[]> = {};

    for (const [key, allowedValues] of Object.entries(values)) {
      result[key] = allowedValues.map((value) =>
        this.cloneJsonValue(value, new WeakSet<object>())
      );
    }

    return result;
  }

  private cloneJsonValue(
    value: unknown,
    ancestors: WeakSet<object>
  ): unknown {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean"
    ) {
      return value;
    }

    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error(
          "Policy argument constraints contain a non-finite number."
        );
      }

      return value;
    }

    if (typeof value !== "object") {
      throw new Error(
        "Policy argument constraints must contain JSON-compatible values."
      );
    }

    if (ancestors.has(value)) {
      throw new Error(
        "Policy argument constraints contain a circular reference."
      );
    }

    ancestors.add(value);

    try {
      if (Array.isArray(value)) {
        return value.map((item) =>
          this.cloneJsonValue(item, ancestors)
        );
      }

      const prototype = Object.getPrototypeOf(value);

      if (
        prototype !== Object.prototype &&
        prototype !== null
      ) {
        throw new Error(
          "Policy argument constraints must contain plain objects."
        );
      }

      const result: Record<string, unknown> = {};

      for (const [key, item] of Object.entries(value)) {
        result[key] = this.cloneJsonValue(item, ancestors);
      }

      return result;
    } finally {
      ancestors.delete(value);
    }
  }

  private deepEqual(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) {
      return true;
    }

    if (
      left === null ||
      right === null ||
      typeof left !== "object" ||
      typeof right !== "object"
    ) {
      return false;
    }

    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right)) {
        return false;
      }

      return (
        left.length === right.length &&
        left.every((value, index) =>
          this.deepEqual(value, right[index])
        )
      );
    }

    const leftPrototype = Object.getPrototypeOf(left);
    const rightPrototype = Object.getPrototypeOf(right);

    if (
      (leftPrototype !== Object.prototype && leftPrototype !== null) ||
      (rightPrototype !== Object.prototype && rightPrototype !== null)
    ) {
      return false;
    }

    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);

    if (leftKeys.length !== rightKeys.length) {
      return false;
    }

    return leftKeys.every((key) => {
      return (
        this.hasOwn(right, key) &&
        this.deepEqual(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key]
        )
      );
    });
  }

  private hasOwn(
    value: object,
    key: string
  ): boolean {
    return Object.prototype.hasOwnProperty.call(value, key);
  }

  private validateEffect(effect: ToolPolicyEffect): void {
    if (!validEffects.includes(effect)) {
      throw new Error(
        `Invalid tool policy effect: ${String(effect)}`
      );
    }
  }

  private validateBooleanOption(
    name: string,
    value: boolean
  ): void {
    if (typeof value !== "boolean") {
      throw new Error(`${name} must be a boolean.`);
    }
  }

  private getTimestamp(): string {
    const date = this.clock();

    if (
      !(date instanceof Date) ||
      Number.isNaN(date.getTime())
    ) {
      throw new Error(
        "Tool policy clock returned an invalid date."
      );
    }

    return date.toISOString();
  }

  private validateId(
    value: string,
    label: string
  ): void {
    if (
      typeof value !== "string" ||
      value.trim().length === 0
    ) {
      throw new Error(`${label} must be a non-empty string.`);
    }
  }
}
