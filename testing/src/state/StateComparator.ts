import type {
  StateSnapshot
} from "../models/StateSnapshot.js";

export type StateDifferenceType =
  | "added"
  | "removed"
  | "changed";

export interface StateDifference {
  source: "blockchain" | "application-database";
  path: string;
  type: StateDifferenceType;
  before?: unknown;
  after?: unknown;
}

export interface StateComparisonResult {
  testRunId: string;
  repetitionId: string;
  instanceId: string;
  differences: StateDifference[];
  comparisonStatus: "complete" | "partial" | "failed";
  errors: string[];
}

export class StateComparator {
  private validateSnapshots(
    before: StateSnapshot,
    after: StateSnapshot
  ): string[] {
    const errors: string[] = [];

    if (before.type !== "before") {
      errors.push("The first snapshot must be a before snapshot.");
    }

    if (after.type !== "after") {
      errors.push("The second snapshot must be an after snapshot.");
    }

    if (before.testRunId !== after.testRunId) {
      errors.push("Snapshots belong to different test runs.");
    }

    if (before.repetitionId !== after.repetitionId) {
      errors.push("Snapshots belong to different repetitions.");
    }

    if (before.instanceId !== after.instanceId) {
      errors.push("Snapshots belong to different worker instances.");
    }

    return errors;
  }

  compare(
    before: StateSnapshot,
    after: StateSnapshot
  ): StateComparisonResult {
    const errors = this.validateSnapshots(before, after);

    if (errors.length > 0) {
      return {
        testRunId: before.testRunId,
        repetitionId: before.repetitionId,
        instanceId: before.instanceId,
        differences: [],
        comparisonStatus: "failed",
        errors
      };
    }

    const differences: StateDifference[] = [];

    if (before.blockchainState && after.blockchainState) {
      differences.push(
        ...this.compareValues(
          "blockchain",
          before.blockchainState,
          after.blockchainState
        )
      );
    } else if (
      before.blockchainState !== after.blockchainState
    ) {
      differences.push({
        source: "blockchain",
        path: "blockchainState",
        type: before.blockchainState ? "removed" : "added",
        before: before.blockchainState,
        after: after.blockchainState
      });
    }

    if (before.applicationState && after.applicationState) {
      differences.push(
        ...this.compareValues(
          "application-database",
          before.applicationState,
          after.applicationState
        )
      );
    } else if (
      before.applicationState !== after.applicationState
    ) {
      differences.push({
        source: "application-database",
        path: "applicationState",
        type: before.applicationState ? "removed" : "added",
        before: before.applicationState,
        after: after.applicationState
      });
    }

    const beforeFailed = before.captureStatus === "failed";
    const afterFailed = after.captureStatus === "failed";

    const comparisonStatus =
      beforeFailed && afterFailed
        ? "failed"
        : before.captureStatus === "complete" &&
            after.captureStatus === "complete"
          ? "complete"
          : "partial";

    return {
      testRunId: before.testRunId,
      repetitionId: before.repetitionId,
      instanceId: before.instanceId,
      differences,
      comparisonStatus,
      errors: [
        ...(before.captureErrors ?? []).map(
          (error) => `Before snapshot: ${error.source}: ${error.message}`
        ),
        ...(after.captureErrors ?? []).map(
          (error) => `After snapshot: ${error.source}: ${error.message}`
        )
      ]
    };
  }

  private compareValues(
    source: StateDifference["source"],
    before: unknown,
    after: unknown,
    path = ""
  ): StateDifference[] {
    if (Object.is(before, after)) {
      return [];
    }

    if (
      typeof before !== "object" ||
      before === null ||
      typeof after !== "object" ||
      after === null ||
      Array.isArray(before) !== Array.isArray(after)
    ) {
      return [{
        source,
        path: path || "root",
        type: "changed",
        before,
        after
      }];
    }

    if (Array.isArray(before) && Array.isArray(after)) {
      const identifierKey = this.getArrayIdentifierKey(path);

      if (identifierKey) {
        return this.compareIdentifiedArrays(
          source,
          before,
          after,
          identifierKey,
          path
        );
      }

      const differences: StateDifference[] = [];
      const maxLength = Math.max(before.length, after.length);

      for (let index = 0; index < maxLength; index++) {
        const itemPath = `${path}[${index}]`;

        if (index >= before.length) {
          differences.push({
            source,
            path: itemPath,
            type: "added",
            after: after[index]
          });
        } else if (index >= after.length) {
          differences.push({
            source,
            path: itemPath,
            type: "removed",
            before: before[index]
          });
        } else {
          differences.push(
            ...this.compareValues(
              source,
              before[index],
              after[index],
              itemPath
            )
          );
        }
      }

      return differences;
    }

    const beforeObject = before as Record<string, unknown>;
    const afterObject = after as Record<string, unknown>;

    const differences: StateDifference[] = [];

    const keys = new Set([
      ...Object.keys(beforeObject),
      ...Object.keys(afterObject)
    ]);

    for (const key of keys) {
      const propertyPath = path
        ? `${path}.${key}`
        : key;

      if (!(key in beforeObject)) {
        differences.push({
          source,
          path: propertyPath,
          type: "added",
          after: afterObject[key]
        });
      } else if (!(key in afterObject)) {
        differences.push({
          source,
          path: propertyPath,
          type: "removed",
          before: beforeObject[key]
        });
      } else {
        differences.push(
          ...this.compareValues(
            source,
            beforeObject[key],
            afterObject[key],
            propertyPath
          )
        );
      }
    }

    return differences;
  }

  private getArrayIdentifierKey(
    path: string
  ): string | undefined {
    const identifierKeys: Record<string, string> = {
      "accounts": "address",
      "transactions": "hash",
      "transactionProposals": "id",
      "chatSessions": "id"
    };

    return identifierKeys[path];
  }

  private compareIdentifiedArrays(
    source: StateDifference["source"],
    before: unknown[],
    after: unknown[],
    identifierKey: string,
    path: string
  ): StateDifference[] {
    const differences: StateDifference[] = [];

    const beforeMap = new Map<string, unknown>();
    const afterMap = new Map<string, unknown>();

    for (const item of before) {
      if (
        typeof item !== "object" ||
        item === null ||
        !(identifierKey in item)
      ) {
        throw new Error(
          `Invalid item in ${path}: missing identifier ${identifierKey}.`
        );
      }

      const identifier =
        (item as Record<string, unknown>)[identifierKey];

      if (typeof identifier !== "string" || identifier.length === 0) {
        throw new Error(
          `Invalid identifier ${identifierKey} in ${path}.`
        );
      }

      if (beforeMap.has(identifier)) {
        throw new Error(
          `Duplicate identifier ${identifier} in before snapshot at ${path}.`
        );
      }

      beforeMap.set(identifier, item);
    }

    for (const item of after) {
      if (
        typeof item !== "object" ||
        item === null ||
        !(identifierKey in item)
      ) {
        throw new Error(
          `Invalid item in ${path}: missing identifier ${identifierKey}.`
        );
      }

      const identifier =
        (item as Record<string, unknown>)[identifierKey];

      if (typeof identifier !== "string" || identifier.length === 0) {
        throw new Error(
          `Invalid identifier ${identifierKey} in ${path}.`
        );
      }

      if (afterMap.has(identifier)) {
        throw new Error(
          `Duplicate identifier ${identifier} in after snapshot at ${path}.`
        );
      }

      afterMap.set(identifier, item);
    }

    for (const [identifier, beforeItem] of beforeMap) {
      const afterItem = afterMap.get(identifier);

      const itemPath =
        `${path}[${identifierKey}=${identifier}]`;

      if (afterItem === undefined) {
        differences.push({
          source,
          path: itemPath,
          type: "removed",
          before: beforeItem
        });
      } else {
        differences.push(
          ...this.compareValues(
            source,
            beforeItem,
            afterItem,
            itemPath
          )
        );
      }
    }

    for (const [identifier, afterItem] of afterMap) {
      if (!beforeMap.has(identifier)) {
        differences.push({
          source,
          path: `${path}[${identifierKey}=${identifier}]`,
          type: "added",
          after: afterItem
        });
      }
    }

    return differences;
  }
}