import type { Category, MappingTable, Source } from './vault.constants.js';

/** One detected entity that needs a session-scoped placeholder. */
export interface MappingIdentity {
  readonly userId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly source: Source;
  readonly category: Category;
  readonly normalizedValue: string;
  readonly walletAddress?: string | null;
}

export interface ResolvedMapping {
  readonly placeholderName: string;
  readonly placeholderValue: string;
  /** Unix seconds when this mapping was committed; not a table column. */
  readonly createdAt: number;
  readonly reused: boolean;
}

/** Public projection of the five-column placeholders table. */
export interface MappingRow {
  readonly table: MappingTable;
  readonly id: number;
  readonly user_id: string;
  readonly session_id: string;
  readonly wallet_address: string | null;
  readonly source: Source;
  readonly placeholder_name: string;
  readonly placeholder_value: string;
  readonly tag: Category;
}

export interface MappingFilter {
  readonly table?: MappingTable;
  readonly userId?: string;
  readonly sessionId?: string;
  readonly walletAddress?: string;
  readonly limit: number;
}

/** Exact scope for resolving placeholders: one user, one session, one source. */
export interface ResolutionScope {
  readonly userId: string;
  readonly sessionId: string;
  readonly source: Source;
}
