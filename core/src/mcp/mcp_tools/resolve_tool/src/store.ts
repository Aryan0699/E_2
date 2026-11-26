import type {
  PlaceholderRecord,
  ResolutionCandidate,
  Source,
  StoredResolution,
} from "./types.js";

export interface PlaceholderLookup {
  readonly userId: string;
  readonly sessionId: string;
  readonly source: Source;
  readonly placeholderNames: ReadonlySet<string>;
}

export interface ResolvedLookup {
  readonly userId: string;
  readonly sessionId: string;
  readonly source: Source;
  readonly resolvedNames: ReadonlySet<string>;
}

export interface ResolveStore {
  lookupPlaceholders(input: PlaceholderLookup): Promise<ReadonlyMap<string, PlaceholderRecord>>;
  persistResolutions(
    candidates: readonly ResolutionCandidate[],
  ): Promise<ReadonlyMap<string, StoredResolution>>;
  lookupResolved(input: ResolvedLookup): Promise<ReadonlyMap<string, StoredResolution>>;
  close(): Promise<void> | void;
}
