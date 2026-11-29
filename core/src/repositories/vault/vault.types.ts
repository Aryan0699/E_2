import type { Category, MappingTable, Source } from './vault.constants.js';

/** One detected entity that needs a session-scoped placeholder. */
export interface MappingIdentity {
  readonly userId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly source: Source;
  readonly category: Category;
  readonly normalizedValue: string;
  /** Exact text the user typed (not part of the identity). Optional: older workers omit it. */
  readonly displayValue?: string | null;
}

export interface ResolvedMapping {
  readonly placeholderName: string;
  readonly placeholderValue: string;
  /** Unix seconds (REAL), as stored. */
  readonly createdAt: number;
  readonly reused: boolean;
}

/** Row shape of web3_placeholders / personal_placeholders. */
export interface MappingRow {
  readonly table: MappingTable;
  readonly id: number;
  readonly user_id: string;
  readonly session_id: string;
  readonly prompt_id: string;
  readonly source: Source;
  readonly placeholder_name: string;
  readonly placeholder_value: string;
  readonly tag: Category;
  readonly created_at: number;
  /** Exact text the user typed; null for rows written before schema v6 or by older workers. */
  readonly display_value?: string | null;
}

/** Row shape of tool_resolutions. */
export interface ResolutionRow {
  readonly id: number;
  readonly user_id: string;
  readonly session_id: string;
  readonly source: Source;
  readonly source_placeholder: string;
  readonly resolved_placeholder: string;
  readonly resolved_value: string;
  readonly tag: Category;
  readonly resolver: string;
  readonly created_at: number;
}

export interface MappingFilter {
  readonly table?: MappingTable;
  readonly userId?: string;
  readonly sessionId?: string;
  readonly promptId?: string;
  readonly limit: number;
}

export interface ResolutionFilter {
  readonly userId?: string;
  readonly sessionId?: string;
  readonly limit: number;
}

/** A value the resolve step found for a firewall placeholder, to record in tool_resolutions. */
export interface NewResolution {
  readonly sourcePlaceholder: string;
  readonly tag: Category;
  readonly resolvedValue: string;
  readonly resolver: string;
}

/** Exact scope for resolving placeholders: one user, one session, one source. */
export interface ResolutionScope {
  readonly userId: string;
  readonly sessionId: string;
  readonly source: Source;
}
