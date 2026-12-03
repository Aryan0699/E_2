// agent-runtime.ts
// The contract between the chat route (core) and an agent runtime (e.g. agents/openai-sdk).
// Types only. Core never imports a runtime statically: server.ts loads the module named by
// CHAT_AGENT_MODULE with a dynamic import() and checks it exports `createChatAgentRuntime`.
// That keeps core's build free of agent code and the runtime swappable.

import type { ExecutionEvents } from '../execution/execution-events.js';
import type { ExecutionService } from '../execution/execution.service.js';
import type { Logger } from '../logger/logger.js';
import type { ModelCredential } from '../secrets/api-keys.js';

/** Firewall verdicts that let a prompt reach the agent (BLOCK never does). */
export type PassedVerdict = 'ALLOW' | 'SUSPICIOUS';

export interface AllowedChainInfo {
  readonly chainId: number;
  readonly name: string;
}

/** Execution choice validated by the host for this request. Wallet signing is the default. */
export interface PromptExecution {
  readonly executionMode?: 'wallet' | 'autopay';
  /** Hash/reference of an authorized session, never its secret token. */
  readonly autopaySessionRef?: string;
}

/** Identity from the verified session and firewall; passed to the agent to scope tool calls. */
export interface WorkflowReply { readonly workflowId: string; readonly subtaskId: string; readonly questionVersion: number }

export interface ChatHost extends PromptExecution {
  readonly workflowReply?: WorkflowReply;
  readonly userId: string;
  readonly chatSessionId: string;
  /** One per chat.send (RunRegistry id). Also the firewall promptId. */
  readonly turnId: string;
  readonly firewall: { readonly verdict: PassedVerdict; readonly traceId: string };
  /** SIWE wallet at the chat boundary; the workflow uses the selected execution wallet after trusted resolution. */
  readonly walletAddress?: string;
  /** The chain verified by SIWE; transaction tools use it instead of a model-supplied chain. */
  readonly walletChainId?: number;
  /** Chains permitted by user policy with their human-readable names. */
  readonly allowedChains?: readonly AllowedChainInfo[];
  /** Smart Contract Mode toggle from the chat UI: contract design/deploy tools exist only when true. */
  readonly contractMode?: boolean;
  /**
   * Smart Contract Mode: firewall-sanitized description of a contract the user analyzed or uploaded in this chat
   * (ABI-derived summary, check results). Never source code; safe to show the model for follow-up questions.
   */
  readonly contractContext?: string;
}

/** Progress of a turn. Stages only: never prompt text, tool arguments or tool output. */
export type ChatEvent =
  | { readonly type: 'simulation_ready'; readonly simulationId: string }
  /** title: the model's short label for the ticket, sanitized (may hold placeholders). */
  | { readonly type: 'ticket_ready'; readonly ticketId: string; readonly executionMode?: 'wallet' | 'autopay'; readonly title?: string }
  | { readonly type: 'reviewing' }
  | { readonly type: 'planning' }
  | { readonly type: 'planned'; readonly steps: number }
  | { readonly type: 'step'; readonly index: number; readonly total: number; readonly state: 'started' | 'succeeded' | 'failed' }
  | { readonly type: 'answering' }
  | { readonly type: 'resumed' }
  | {
    readonly type: 'trace'; readonly details: {
      readonly kind: string;
      readonly label: string;
      readonly status: 'running' | 'success' | 'warning' | 'failed';
      readonly input?: string;
      readonly output?: string;
      readonly ticketId?: string;
      readonly stepIndex?: number;
    }
  }
  /** The previous question timed out; this message was handled as a new request. */
  | { readonly type: 'previous_question_expired' }
  // --- Telemetry contract (every architecture emits these; core persists them, never sends them to the client) ---
  /** One tool invocation. args/result are the model-side (placeholder) forms, already redacted by the runtime. */
  | { readonly type: 'tool_call'; readonly component: string; readonly tool: string; readonly phase: 'start' | 'end';
    readonly callId: string; readonly status?: 'success' | 'failed'; readonly code?: string;
    readonly args?: string; readonly result?: string; readonly ms?: number }
  /** Model tokens spent by one component call (builder, planner, reviewer, ... ); free-form component names. */
  | { readonly type: 'model_usage'; readonly component: string; readonly model: string;
    readonly inputTokens: number; readonly outputTokens: number; readonly requests?: number }
  /** A gate decision by a component (reviewer approve/rebuild/cannot_proceed, planner mode, budget stop, ...). */
  | { readonly type: 'decision'; readonly component: string; readonly decision: string; readonly detail?: string };

/** Telemetry event types: persisted for evaluation/audit, never forwarded as chat status. */
export const TELEMETRY_EVENT_TYPES = new Set<ChatEvent['type']>(['tool_call', 'model_usage', 'decision']);

/** Scope of a turn whose events may arrive after the turn returned (e.g. a workflow stage resumed by a ticket). */
export interface TurnScope { readonly userId: string; readonly chatSessionId: string; readonly turnId: string }

export interface ChatTurnOptions {
  readonly signal: AbortSignal;
  /** Called synchronously for each event of THIS turn only. */
  readonly onEvent: (event: ChatEvent) => void;
}

export type ChatTurnStatus = 'completed' | 'failed' | 'waiting' | 'cancelled';

export interface ChatTurn {
  readonly status: ChatTurnStatus;
  /** agent_runs.id: one per task; can span several turns when the agent asks a question. */
  readonly runId: string | null;
  /** The answer, the question (status 'waiting'), or the failure message. Sanitized: may contain placeholders. */
  readonly text: string;
  /** A short chat title the model suggested on this turn. Sanitized; core keeps it only for completed turns. */
  readonly title?: string;
}

import type { ChatAttachmentMeta } from './attachment-store.js';

export interface ChatHistoryMessage {
  readonly role: 'user' | 'assistant';
  /** Sanitized text as stored; core rehydrates it for the owner. */
  readonly content: string;
  readonly createdAt: number;
  readonly turnId?: string;
  readonly traceAvailable?: boolean;
  readonly attachments?: readonly ChatAttachmentMeta[];
  /** A contract was generated in this turn; the app renders its report card under the reply. */
  readonly contractArtifactId?: string;
}

/** A chat and its owner, from the verified session. Scopes vault lookups and cancels. */
export interface ChatScope extends PromptExecution {
  readonly userId: string;
  readonly chatSessionId: string;
}

/**
 * Host-side reference handling for tool calls. The model only ever sees placeholders
 * (<Placeholder_Public_address1>, <Resolved1>); the gate swaps in real values on the way into a tool
 * and masks them again on the way out.
 */
export interface ReferenceGate {
  /** Returns args with references replaced by real values, or an error to return to the model. */
  resolveArgs(
    args: Record<string, unknown> | null,
    scope: ChatScope,
    /** The tool being called; selects its literal text fields (e.g. a token name). */
    toolName?: string,
  ): Promise<{ ok: true; args: Record<string, unknown> | null } | { ok: false; code: string; message: string }>;
  /** Replaces real values this chat knows about with their placeholders. */
  maskOutput(text: string, scope: ChatScope): Promise<string>;
  /**
   * Saves a host-verified exact decimal (e.g. confirmed proceeds in base units) as a new
   * <Placeholder_NumberN> for this chat and returns the placeholder. Absent when the vault is read-only.
   */
  saveNumber?(value: string, scope: ChatScope): Promise<string>;
}

/** Owner-only workflow progress. Sanitized text; no raw transactions or session secrets. */
export interface WorkflowUpdate {
  readonly workflowId: string;
  readonly activeSubtaskId?: string;
  readonly questionVersion?: number;
  readonly status: string;
  readonly updatedAt: number;
  readonly subtasks: readonly { readonly id: string; readonly task: string; readonly status: string }[];
  readonly ticketIds: readonly string[];
  readonly simulationIds: readonly string[];
  readonly executionMode: 'wallet' | 'autopay';
}

export interface ChatAgentRuntime {
  /** Architecture name (e.g. "minimal-wallet", "planned-wallet"); recorded with each turn's telemetry. */
  readonly name?: string;
  /** One turn. Resolves even on failure or abort (status says which); rejects only on bugs. */
  handle(text: string, host: ChatHost, options: ChatTurnOptions): Promise<ChatTurn>;
  /** Cancel a question the agent is waiting on in this chat. Null if nothing is waiting. */
  cancelWaiting(chat: ChatScope): Promise<ChatTurn | null>;
  /** Last `limit` messages of a chat, oldest first. */
  history(chatSessionId: string, limit: number): ChatHistoryMessage[];
  workflow?(scope: ChatScope): WorkflowUpdate | null;
  subscribeWorkflow?(scope: ChatScope, listener: (update: WorkflowUpdate) => void): () => void;
  close(): Promise<void>;
}

export interface ChatAgentRuntimeDeps {
  readonly runTimeoutMs?: number;
  readonly execution?: { readonly service: Pick<ExecutionService, 'getTicket' | 'reject'>; readonly events: ExecutionEvents };
  readonly logger: Logger;
  /** Absent until reference resolution is wired; tools then see placeholders unchanged. */
  readonly references?: ReferenceGate;
  /**
   * Persistent event sink for work that continues after `handle()` returned (background workflow stages).
   * Records trace rows, telemetry and ticket titles exactly like a live turn; nothing reaches a socket.
   */
  readonly events?: (scope: TurnScope) => (event: ChatEvent) => void;
  /**
   * The user's own model key (Settings → API keys), looked up per model call. Null: use the server's key.
   * The returned key must only be handed to the model client: never logged, traced or put in model input.
   */
  readonly credentials?: { readonly model: (userId: string) => ModelCredential | null };
}

export type CreateChatAgentRuntime = (deps: ChatAgentRuntimeDeps) => Promise<ChatAgentRuntime>;
