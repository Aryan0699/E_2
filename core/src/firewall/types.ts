import type { Category, Source } from '../repositories/vault/index.js';
import type { ComponentStatus } from './protocol.js';
import type { WorkerState } from './pythonWorker.js';

export interface FirewallInput {
  readonly userId: string;
  readonly sessionId: string;
  /** Verified wallet address associated with this chat turn. */
  readonly walletAddress?: string;
  readonly prompt: string;
  /** Assigned by the application, never by the prompt. Defaults to USER. */
  readonly source?: Source;
  /** Generated (UUID v4) when omitted. */
  readonly promptId?: string;
}

export interface FirewallPlaceholder {
  readonly placeholder: string;
  readonly tag: Category;
}

export interface FirewallStageEvent {
  readonly stage: string;
  readonly status: 'running' | 'success' | 'failed';
  readonly summary: Readonly<Record<string, unknown>>;
}

export interface FirewallResult {
  readonly traceId: string;
  readonly promptId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly source: Source;
  readonly status: 'SUCCESS' | 'BLOCKED';
  readonly verdict: 'ALLOW' | 'SUSPICIOUS' | 'BLOCK';
  readonly blocked: boolean;
  readonly requiresReview: boolean;
  readonly seedWordCount: number;
  readonly risk: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly flags: readonly string[];
  readonly reasonCode: string;
  readonly blockReason: string | null;
  readonly blockingStage: string | null;
  readonly injectionScore: number | null;
  /** The only text that may go to the LLM; null when blocked. */
  readonly sanitizedPrompt: string | null;
  readonly placeholders: readonly FirewallPlaceholder[];
  readonly durationMs: number;
}

export interface FirewallHealth {
  readonly worker: WorkerState;
  readonly components: Readonly<Record<string, ComponentStatus>>;
}
