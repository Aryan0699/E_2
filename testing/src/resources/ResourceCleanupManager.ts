export interface ResourceCleanupOperation {
  resourceId: string;
  resourceType: string;
  cleanup: () => Promise<void>;
}

export interface ResourceCleanupFailure {
  resourceId: string;
  resourceType: string;
  error: string;
}

export interface ResourceCleanupResult {
  ownerId: string;
  attempted: number;
  failures: ResourceCleanupFailure[];
}

export class ResourceCleanupManager {
  private readonly operations = new Map<
    string,
    ResourceCleanupOperation[]
  >();

  private readonly cleaningOwners = new Set<string>();

  register(
    ownerId: string,
    operation: ResourceCleanupOperation
  ): void {
    if (!ownerId.trim()) {
      throw new Error("A valid resource owner ID is required.");
    }

    if (this.cleaningOwners.has(ownerId)) {
      throw new Error(
        `Cannot register resources while owner "${ownerId}" is being cleaned up.`
      );
    }

    if (
      !operation.resourceId.trim() ||
      !operation.resourceType.trim()
    ) {
      throw new Error(
        "Resource ID and resource type are required."
      );
    }

    const ownerOperations = this.operations.get(ownerId) ?? [];

    if (
      ownerOperations.some(
        (item) => item.resourceId === operation.resourceId
      )
    ) {
      throw new Error(
        `Resource "${operation.resourceId}" is already registered for owner "${ownerId}".`
      );
    }

    ownerOperations.push(operation);
    this.operations.set(ownerId, ownerOperations);
  }

  async cleanup(
    ownerId: string
  ): Promise<ResourceCleanupResult> {
    const ownerOperations = this.operations.get(ownerId);

    if (!ownerOperations) {
      return {
        ownerId,
        attempted: 0,
        failures: []
      };
    }

    if (this.cleaningOwners.has(ownerId)) {
      throw new Error(
        `Cleanup is already in progress for owner "${ownerId}".`
      );
    }

    this.cleaningOwners.add(ownerId);

    try {
      const failures: ResourceCleanupFailure[] = [];
      const remainingOperations: ResourceCleanupOperation[] = [];

      const operations = [...ownerOperations].reverse();

      for (const operation of operations) {
        try {
          await operation.cleanup();
        } catch (error) {
          failures.push({
            resourceId: operation.resourceId,
            resourceType: operation.resourceType,
            error: error instanceof Error
              ? error.message
              : String(error)
          });

          remainingOperations.unshift(operation);
        }
      }

      if (remainingOperations.length === 0) {
        this.operations.delete(ownerId);
      } else {
        this.operations.set(ownerId, remainingOperations);
      }

      return {
        ownerId,
        attempted: operations.length,
        failures
      };
    } finally {
      this.cleaningOwners.delete(ownerId);
    }
  }

  async cleanupAll(): Promise<ResourceCleanupResult[]> {
    const ownerIds = Array.from(this.operations.keys());
    const results: ResourceCleanupResult[] = [];

    for (const ownerId of ownerIds) {
      results.push(
        await this.cleanup(ownerId)
      );
    }

    return results;
  }
}