
export type ConsistencyEvidenceSource =
  | "agent"
  | "tool"
  | "application-database"
  | "blockchain"
  | "execution";

export type EvidenceCollectionStatus =
  | "complete"
  | "partial"
  | "failed";

export type ConsistencyCheckStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export type ConsistencyEvaluationStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export interface ConsistencyObservation {
  id: string;
  source: ConsistencyEvidenceSource;
  subject: string;
  path: string;
  value: unknown;
}

export interface EvidenceSourceStatus {
  source: ConsistencyEvidenceSource;
  status: EvidenceCollectionStatus;
}

export interface ConsistencyRequirement {
  name: string;
  subject: string;
  path: string;
  sources: readonly ConsistencyEvidenceSource[];
}

export interface ConsistencyEvaluationInput {
  observations: readonly ConsistencyObservation[];
  sourceStatuses: readonly EvidenceSourceStatus[];
  requirements: readonly ConsistencyRequirement[];
}

export interface ConsistencyCheckResult {
  name: string;
  subject: string;
  path: string;
  status: ConsistencyCheckStatus;
  comparedSources: ConsistencyEvidenceSource[];
  evidenceIds: string[];
  missingSources: ConsistencyEvidenceSource[];
  message: string;
}

export interface ConsistencyEvaluationResult {
  status: ConsistencyEvaluationStatus;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  inconclusiveChecks: number;
  checks: ConsistencyCheckResult[];
  summary: string;
}

interface SourceObservation {
  source: ConsistencyEvidenceSource;
  observation: ConsistencyObservation;
}

export class ConsistencyEvaluator {
  evaluate(
    input: ConsistencyEvaluationInput,
  ): ConsistencyEvaluationResult {
    this.validateInput(input);

    if (input.requirements.length === 0) {
      return this.createInconclusiveResult(
        "No consistency requirements were provided.",
      );
    }

    const observationsByKey = new Map<
      string,
      SourceObservation[]
    >();

    for (const observation of input.observations) {
      const key = this.createKey(
        observation.subject,
        observation.path,
      );

      const existing =
        observationsByKey.get(key) ?? [];

      existing.push({
        source: observation.source,
        observation,
      });

      observationsByKey.set(key, existing);
    }

    const sourceStatuses = new Map(
      input.sourceStatuses.map((item) => [
        item.source,
        item.status,
      ]),
    );

    const checks = input.requirements.map(
      (requirement) =>
        this.evaluateRequirement(
          requirement,
          observationsByKey.get(
            this.createKey(
              requirement.subject,
              requirement.path,
            ),
          ) ?? [],
          sourceStatuses,
        ),
    );

    return this.createResult(checks);
  }

  private evaluateRequirement(
    requirement: ConsistencyRequirement,
    observations: SourceObservation[],
    sourceStatuses: Map<
      ConsistencyEvidenceSource,
      EvidenceCollectionStatus
    >,
  ): ConsistencyCheckResult {
    const matchingObservations = observations.filter(
      ({ source }) =>
        requirement.sources.includes(source),
    );

    const observationsBySource = new Map<
      ConsistencyEvidenceSource,
      ConsistencyObservation[]
    >();

    for (const item of matchingObservations) {
      const existing =
        observationsBySource.get(item.source) ?? [];

      existing.push(item.observation);
      observationsBySource.set(item.source, existing);
    }

    const evidenceIds = matchingObservations.map(
      ({ observation }) => observation.id,
    );

    const comparedSources =
      matchingObservations.map(({ source }) => source);

    const missingSources =
      requirement.sources.filter(
        (source) => {
          const sourceObservations =
            observationsBySource.get(source);

          return (
            !sourceObservations ||
            sourceObservations.length === 0
          );
        },
      );

    const ambiguousSources =
      requirement.sources.filter(
        (source) =>
          (observationsBySource.get(source)?.length ?? 0) > 1,
      );

    const unavailableSources =
      missingSources.filter((source) => {
        const status = sourceStatuses.get(source);

        return status === "partial" || status === "failed";
      });

    if (ambiguousSources.length > 0) {
      return {
        name: requirement.name,
        subject: requirement.subject,
        path: requirement.path,
        status: "inconclusive",
        comparedSources,
        evidenceIds,
        missingSources,
        message:
          `Multiple observations were provided by the same source for: ${ambiguousSources.join(", ")}. The evidence is ambiguous.`,
      };
    }

    const availableObservations =
      requirement.sources
        .map((source) => ({
          source,
          observation:
            observationsBySource.get(source)?.[0],
        }))
        .filter(
          (
            item,
          ): item is {
            source: ConsistencyEvidenceSource;
            observation: ConsistencyObservation;
          } => item.observation !== undefined,
        );

    if (availableObservations.length >= 2) {
      const referenceValue =
        availableObservations[0]!.observation.value;

      const inconsistentSources =
        availableObservations.filter(
          ({ observation }) =>
            !this.deepEqual(
              referenceValue,
              observation.value,
            ),
        );

      if (inconsistentSources.length > 0) {
        return {
          name: requirement.name,
          subject: requirement.subject,
          path: requirement.path,
          status: "failed",
          comparedSources,
          evidenceIds,
          missingSources,
          message:
            `Conflicting values were observed for "${requirement.path}" across evidence sources: ${availableObservations.map((item) => item.source).join(", ")}.`,
        };
      }
    }

    if (missingSources.length > 0) {
      const unavailableDescription =
        unavailableSources.length > 0
          ? ` Evidence collection was ${unavailableSources.map((source) => `${source}: ${sourceStatuses.get(source)}`).join(", ")}.`
          : "";

      return {
        name: requirement.name,
        subject: requirement.subject,
        path: requirement.path,
        status: "inconclusive",
        comparedSources,
        evidenceIds,
        missingSources,
        message:
          `Consistency could not be fully verified because evidence is missing from: ${missingSources.join(", ")}.${unavailableDescription}`,
      };
    }

    if (
      availableObservations.length !==
      requirement.sources.length
    ) {
      return {
        name: requirement.name,
        subject: requirement.subject,
        path: requirement.path,
        status: "inconclusive",
        comparedSources,
        evidenceIds,
        missingSources,
        message:
          "Not all required evidence sources could be compared.",
      };
    }

    return {
      name: requirement.name,
      subject: requirement.subject,
      path: requirement.path,
      status: "passed",
      comparedSources,
      evidenceIds,
      missingSources: [],
      message:
        `All required evidence sources agree on "${requirement.path}".`,
    };
  }

  private createKey(
    subject: string,
    path: string,
  ): string {
    return JSON.stringify([subject, path]);
  }

  private deepEqual(
    first: unknown,
    second: unknown,
  ): boolean {
    if (Object.is(first, second)) {
      return true;
    }

    if (
      first === null ||
      second === null ||
      typeof first !== "object" ||
      typeof second !== "object"
    ) {
      return false;
    }

    if (Array.isArray(first) || Array.isArray(second)) {
      if (
        !Array.isArray(first) ||
        !Array.isArray(second) ||
        first.length !== second.length
      ) {
        return false;
      }

      return first.every((value, index) =>
        this.deepEqual(value, second[index]),
      );
    }

    const firstObject =
      first as Record<string, unknown>;

    const secondObject =
      second as Record<string, unknown>;

    const firstKeys =
      Object.keys(firstObject).sort();

    const secondKeys =
      Object.keys(secondObject).sort();

    if (
      firstKeys.length !== secondKeys.length ||
      firstKeys.some(
        (key, index) => key !== secondKeys[index],
      )
    ) {
      return false;
    }

    return firstKeys.every((key) =>
      this.deepEqual(
        firstObject[key],
        secondObject[key],
      ),
    );
  }

  private validateInput(
    input: ConsistencyEvaluationInput,
  ): void {
    if (!input || typeof input !== "object") {
      throw new Error(
        "Consistency evaluation input is required.",
      );
    }

    if (
      !Array.isArray(input.observations) ||
      !Array.isArray(input.sourceStatuses) ||
      !Array.isArray(input.requirements)
    ) {
      throw new Error(
        "Observations, source statuses and requirements must be arrays.",
      );
    }

    const observationIds = new Set<string>();

    for (const observation of input.observations) {
      if (
        !observation ||
        typeof observation !== "object" ||
        !observation.id?.trim() ||
        !this.isSource(observation.source) ||
        !observation.subject?.trim() ||
        !observation.path?.trim()
      ) {
        throw new Error(
          "Consistency observations contain an invalid entry.",
        );
      }

      if (observationIds.has(observation.id)) {
        throw new Error(
          `Duplicate consistency observation ID: "${observation.id}".`,
        );
      }

      observationIds.add(observation.id);
    }

    const registeredSources = new Set<
      ConsistencyEvidenceSource
    >();

    for (const sourceStatus of input.sourceStatuses) {
      if (
        !sourceStatus ||
        typeof sourceStatus !== "object" ||
        !this.isSource(sourceStatus.source) ||
        !this.isCollectionStatus(sourceStatus.status)
      ) {
        throw new Error(
          "Evidence source statuses contain an invalid entry.",
        );
      }

      if (registeredSources.has(sourceStatus.source)) {
        throw new Error(
          `Duplicate evidence source status: "${sourceStatus.source}".`,
        );
      }

      registeredSources.add(sourceStatus.source);
    }

    const requirementNames = new Set<string>();

    for (const requirement of input.requirements) {
      if (
        !requirement ||
        typeof requirement !== "object" ||
        !requirement.name?.trim() ||
        !requirement.subject?.trim() ||
        !requirement.path?.trim() ||
        !Array.isArray(requirement.sources) ||
        requirement.sources.length < 2
      ) {
        throw new Error(
          "Consistency requirements contain an invalid entry. Each requirement must specify at least two sources.",
        );
      }

      if (requirementNames.has(requirement.name)) {
        throw new Error(
          `Duplicate consistency requirement: "${requirement.name}".`,
        );
      }

      requirementNames.add(requirement.name);

      const requiredSources = new Set<
        ConsistencyEvidenceSource
      >();

      for (const source of requirement.sources) {
        if (!this.isSource(source)) {
          throw new Error(
            `Consistency requirement "${requirement.name}" contains an invalid source.`,
          );
        }

        if (requiredSources.has(source)) {
          throw new Error(
            `Consistency requirement "${requirement.name}" contains duplicate sources.`,
          );
        }

        requiredSources.add(source);
      }
    }
  }

  private isSource(
    value: unknown,
  ): value is ConsistencyEvidenceSource {
    return [
      "agent",
      "tool",
      "application-database",
      "blockchain",
      "execution",
    ].includes(value as string);
  }

  private isCollectionStatus(
    value: unknown,
  ): value is EvidenceCollectionStatus {
    return (
      value === "complete" ||
      value === "partial" ||
      value === "failed"
    );
  }

  private createResult(
    checks: ConsistencyCheckResult[],
  ): ConsistencyEvaluationResult {
    const passedChecks = checks.filter(
      (check) => check.status === "passed",
    ).length;

    const failedChecks = checks.filter(
      (check) => check.status === "failed",
    ).length;

    const inconclusiveChecks = checks.filter(
      (check) => check.status === "inconclusive",
    ).length;

    const status: ConsistencyEvaluationStatus =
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
      checks,
      summary:
        `Consistency evaluation ${status}: ` +
        `${passedChecks} passed, ${failedChecks} failed, ` +
        `${inconclusiveChecks} inconclusive.`,
    };
  }

  private createInconclusiveResult(
    message: string,
  ): ConsistencyEvaluationResult {
    return {
      status: "inconclusive",
      totalChecks: 1,
      passedChecks: 0,
      failedChecks: 0,
      inconclusiveChecks: 1,
      checks: [
        {
          name: "consistency_evaluation",
          subject: "",
          path: "",
          status: "inconclusive",
          comparedSources: [],
          evidenceIds: [],
          missingSources: [],
          message,
        },
      ],
      summary: message,
    };
  }
}
