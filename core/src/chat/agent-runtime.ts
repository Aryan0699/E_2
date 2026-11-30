// agent-runtime.ts
// The contract between the chat route (core) and an agent runtime (e.g. agents/openai-sdk).
// Types only. Core never imports a runtime statically: server.ts loads the module named by
// CHAT_AGENT_MODULE with a dynamic import() and checks it exports `createChatAgentRuntime`.
// That keeps core's build free of agent code and the runtime swappable.

import type { Logger } from '../logger/logger.js';

/** Firewall verdicts that let a prompt reach the agent (BLOCK never does). */
export type PassedVerdict = 'ALLOW' | 'SUSPICIOUS';

export interface AllowedChainInfo {
  readonly chainId: number;
  readonly name: string;
}

/**
 * Who is asking, from the verified session and the firewall. Never from the client
 * payload or the model. Passed to the agent per turn so tool calls can be scoped to it.
 */
export interface ChatHost {
  readonly userId: string;
  readonly chatSessionId: string;
  /** One per chat.send (RunRegistry id). Also the firewall promptId. */
  readonly turnId: string;
  readonly firewall: { readonly verdict: PassedVerdict; readonly traceId: string };
  /** The wallet the user signed in with (SIWE); the account transaction tools act for. */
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
  | { readonly type: 'ticket_ready'; readonly ticketId: string }
  | { readonly type: 'reviewing' }
  | { readonly type: 'planning' }
  | { readonly type: 'planned'; readonly steps: number }
  | { readonly type: 'step'; readonly index: number; readonly total: number; readonly state: 'started' | 'succeeded' | 'failed' }
  | { readonly type: 'answering' }
  | { readonly type: 'resumed' }
  /** The previous question timed out; this message was handled as a new request. */
  | { readonly type: 'previous_question_expired' };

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
}

export interface ChatHistoryMessage {
  readonly role: 'user' | 'assistant';
  /** Sanitized text as stored; core rehydrates it for the owner. */
  readonly content: string;
  readonly createdAt: number;
}

/** A chat and its owner, from the verified session. Scopes vault lookups and cancels. */
export interface ChatScope {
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
}

export interface ChatAgentRuntime {
  /** One turn. Resolves even on failure or abort (status says which); rejects only on bugs. */
  handle(text: string, host: ChatHost, options: ChatTurnOptions): Promise<ChatTurn>;
  /** Cancel a question the agent is waiting on in this chat. Null if nothing is waiting. */
  cancelWaiting(chat: ChatScope): Promise<ChatTurn | null>;
  /** Last `limit` messages of a chat, oldest first. */
  history(chatSessionId: string, limit: number): ChatHistoryMessage[];
  close(): Promise<void>;
}

export interface ChatAgentRuntimeDeps {
  readonly logger: Logger;
  /** Absent until reference resolution is wired; tools then see placeholders unchanged. */
  readonly references?: ReferenceGate;
}

export type CreateChatAgentRuntime = (deps: ChatAgentRuntimeDeps) => Promise<ChatAgentRuntime>;
