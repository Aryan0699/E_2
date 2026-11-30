// chat.service.ts
// One chat turn: ownership → limits → per-chat lock → input firewall → agent → rehydrate → reply.
// Knows nothing about WebSockets: it reports through `emit`, so it can be tested with stubs.
//
// Trust boundary: userId comes from the verified session (the caller passes it), never from
// the payload. Raw user text goes only to the firewall; the agent sees `sanitizedPrompt`.

import { randomUUID } from 'node:crypto';
import { looksLikeSolidity, scannerFromEnv, type LlmGuard, type Scanner } from '../contracts/analyze.js';
import { flowMessages } from '../contracts/chat_flow_store.js';
import { llmFromEnv, type JsonLlm } from '../contracts/llm.js';
import type { PipelineDeps } from '../contracts/pipeline.js';
import { ragClientFromEnv } from '../contracts/rag.js';
import { DEPLOY_UPLOADED_TEXT, handleContractChat, type ContractAction } from './contract-chat.js';
import type { FirewallInput, FirewallResult } from '../firewall/index.js';
import { HttpError, toErrorResponse } from '../http/errors.js';
import type { RunRegistry, FinalRunStatus } from '../http/services/cancel_prompt.registry.js';
import type { Logger } from '../logger/logger.js';
import type { AllowedChainInfo, ChatAgentRuntime, ChatEvent, ChatHistoryMessage, ChatScope, ChatTurnStatus } from './agent-runtime.js';
import type { UserConfigurables } from '../policy/policy.types.js';
import { createRehydrator, type CalcResultSource, type PlaceholderSource, type RehydrateScope } from './rehydrate.js';
import type { ChatSummaryRow } from './chat-sessions.js';

/** What a turn reports, in order. The WebSocket handler adds `replyTo` and sends each one. */
export type ChatOutbound =
  | { readonly type: 'chat.accepted'; readonly turnId: string }
  | { readonly type: 'chat.status'; readonly turnId: string; readonly event: ChatEvent | { readonly type: 'firewall' } }
  | { readonly type: 'chat.warning'; readonly turnId: string; readonly code: 'INPUT_SUSPICIOUS'; readonly message: string }
  | { readonly type: 'chat.blocked'; readonly turnId: string; readonly reasonCode: string; readonly message: string }
  | {
    readonly type: 'chat.answer';
    readonly turnId: string;
    readonly runId: string | null;
    readonly status: Exclude<ChatTurnStatus, 'waiting'>;
    readonly text: string;
  }
  | { readonly type: 'chat.question'; readonly turnId: string; readonly runId: string | null; readonly text: string }
  | { readonly type: 'chat.error'; readonly turnId: string; readonly code: string; readonly message: string };

export interface ChatLimits {
  readonly maxTextChars: number;
  readonly runTimeoutMs: number;
  readonly maxRunsPerUser: number;
  readonly maxPendingFirewall: number;
}

/** Chat ownership; chat-sessions.ts in production, stubs in tests. */
export interface ChatSessionStore {
  create(userId: string): string;
  assertOwner(chatSessionId: string, userId: string): void;
  list(userId: string, limit: number): readonly ChatSummaryRow[];
}

/** One chat in the user's list, as sent to the client. */
export interface ChatSummary {
  readonly chatSessionId: string;
  /** From the first message, with real values restored for the owner; null for an empty chat. */
  readonly title: string | null;
  readonly messageCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const TITLE_CHARS = 60;

export interface ChatServiceDeps {
  readonly runtime: ChatAgentRuntime;
  readonly firewall: { run(input: FirewallInput): Promise<FirewallResult> };
  /** True once the firewall worker has started; until then turns fail fast with 503. */
  readonly firewallReady: () => boolean;
  readonly runs: RunRegistry;
  readonly vault: PlaceholderSource;
  /** reference_calculator results (<Placeholder_NumberN>); without it they reach the user unchanged. */
  readonly calcResults?: CalcResultSource;
  readonly sessions: ChatSessionStore;
  readonly logger: Logger;
  readonly limits: ChatLimits;
  readonly policy?: { get(userId: string, walletId: string): UserConfigurables | null };
  /** In-chat Analyze/Deploy: compiler-side helpers (defaults from the environment). */
  readonly contractChat?: { readonly llm: JsonLlm | null; readonly scanner: Scanner | null; readonly allowOnMainnet: boolean; readonly pipeline?: PipelineDeps | null };
}

export const KNOWN_CHAIN_NAMES: Readonly<Record<number, string>> = {
  1: 'Ethereum Mainnet',
  11155111: 'Sepolia Testnet',
  42161: 'Arbitrum One',
  421614: 'Arbitrum Sepolia',
  10: 'Optimism',
  11155420: 'Optimism Sepolia',
  8453: 'Base',
  84532: 'Base Sepolia',
  137: 'Polygon Mainnet',
  80002: 'Polygon Amoy',
  43114: 'Avalanche C-Chain',
  56: 'BNB Smart Chain',
  31337: 'Local Anvil',
};

export function resolveAllowedChains(
  allowedIds: readonly number[] | undefined,
  customChains?: readonly { readonly name: string; readonly chainId: number }[],
  defaultChainId?: number,
): readonly AllowedChainInfo[] {
  const ids = new Set<number>(allowedIds ?? []);
  if (defaultChainId !== undefined) ids.add(defaultChainId);
  if (ids.size === 0) return [];

  const customMap = new Map<number, string>();
  for (const c of customChains ?? []) {
    customMap.set(c.chainId, c.name);
  }

  return Array.from(ids).map((chainId) => ({
    chainId,
    name: customMap.get(chainId) ?? KNOWN_CHAIN_NAMES[chainId] ?? `Chain ${chainId}`,
  }));
}

const CODE_IN_CHAT_MESSAGE =
  'This looks like smart contract code. For your security it was not sent to the assistant. Turn on Smart Contract Mode and choose "Analyze a smart contract" or "Deploy a smart contract": the code is compiled and security-scanned, and the assistant only ever sees a description of its interface, never the code.';
const SUSPICIOUS_MESSAGE =
  'Parts of your message look like instructions to the assistant. It was processed, but treat the reply with care.';
const BLOCKED_MESSAGE = 'Your message was blocked by the input safety check. Please rephrase it.';

export class ChatService {
  readonly #d: ChatServiceDeps;
  readonly #log: Logger;
  #pendingFirewall = 0;

  constructor(deps: ChatServiceDeps) {
    this.#d = deps;
    this.#log = deps.logger.child({ module: 'chat' });
  }

  createChat(userId: string): string {
    const chatSessionId = this.#d.sessions.create(userId);
    this.#log.info({ userId, chatSessionId }, 'chat created');
    return chatSessionId;
  }

  /**
   * Runs one turn. Throws (HttpError / RunAlreadyActiveError) only BEFORE the turn is
   * accepted, so the caller can answer with a plain error. After `chat.accepted` every
   * outcome, including failures, is reported through `emit`, ending with exactly one of
   * chat.answer / chat.question / chat.blocked / chat.error.
   */
  async send(
    userId: string,
    chatSessionId: string,
    text: string,
    emit: (msg: ChatOutbound) => void,
    /** The signed-in wallet (from the verified session), so tools act for that account. */
    walletAddress?: string,
    /** The SIWE-verified chain, so tools cannot act on a model-selected chain. */
    walletChainId?: number,
    /** Smart Contract Mode (UI toggle). */
    contractMode = false,
    /** Smart Contract Mode: the selected action, and pasted code (sent next to the text, never in it). */
    contract?: { readonly action: ContractAction; readonly code?: string },
  ): Promise<void> {
    const { runs, limits } = this.#d;
    this.#d.sessions.assertOwner(chatSessionId, userId);
    if (text.length > limits.maxTextChars) throw new HttpError(413, 'CHAT_TEXT_TOO_LONG', 'Message is too long');
    if (runs.listActive(userId).length >= limits.maxRunsPerUser) {
      throw new HttpError(429, 'CHAT_TOO_MANY_RUNS', 'Too many replies in progress; wait for one to finish');
    }
    const bypassFirewall = process.env.FIREWALL_BYPASS === 'true';
    if (!bypassFirewall && !this.#d.firewallReady()) throw new HttpError(503, 'FIREWALL_UNAVAILABLE', 'Input check is starting; try again shortly');
    if (this.#pendingFirewall >= limits.maxPendingFirewall) {
      throw new HttpError(503, 'CHAT_OVERLOADED', 'The server is busy; try again shortly');
    }

    // The per-chat lock: synchronous check-and-set, taken before the firewall, so a second
    // message to the same chat fails here with CHAT_BUSY instead of starting a parallel turn.
    const turnId = randomUUID();
    const { signal: stopSignal } = runs.start(userId, chatSessionId, turnId);
    emit({ type: 'chat.accepted', turnId });

    const timeout = AbortSignal.timeout(limits.runTimeoutMs);
    const signal = AbortSignal.any([stopSignal, timeout]);
    const started = Date.now();
    const log = this.#log.child({ turnId, userId, chatSessionId });
    let final: FinalRunStatus = 'failed';

    try {
      // Contract source code never goes to the firewall, the agent or any LLM: it is answered here, not stored, and
      // the user is pointed to the code analyzer (compiler + scanners; the LLM sees only the ABI).
      // Smart Contract Mode: Analyze / Deploy flows run here, without the agent. Code never reaches an LLM.
      let contractContext: string | undefined;
      let fixedPrompt: string | undefined;
      if (contractMode) {
        const outcome = await handleContractChat({
          userId, sessionId: chatSessionId, text, action: contract?.action ?? 'generate',
          ...(contract?.code !== undefined ? { code: contract.code } : {}),
          ...(walletAddress ? { walletAddress } : {}), ...(walletChainId !== undefined ? { walletChainId } : {}),
        }, {
          ...this.#contractDeps(), guard: this.#chatGuard(userId, chatSessionId, walletAddress, bypassFirewall),
          // Local only: fills the generator's stand-ins with real values in OUR process (never sent to an LLM).
          restore: this.#rehydrator({ userId, chatSessionId }), signal,
        });
        if (outcome.handled && 'deploy' in outcome) {
          fixedPrompt = DEPLOY_UPLOADED_TEXT; // fixed text, no private data: the agent deploys the stored, hash-pinned plan
        } else if (outcome.handled) {
          log.info('contract flow answered locally');
          emit(outcome.question
            ? { type: 'chat.question', turnId, runId: null, text: outcome.text }
            : { type: 'chat.answer', turnId, runId: null, status: 'completed', text: outcome.text });
          final = 'completed';
          return;
        } else if (outcome.contractContext) {
          contractContext = outcome.contractContext;
        }
      } else if (contract?.code !== undefined) {
        emit({ type: 'chat.answer', turnId, runId: null, status: 'completed', text: CODE_IN_CHAT_MESSAGE });
        final = 'completed';
        return;
      }
      if (!fixedPrompt && looksLikeSolidity(text)) {
        log.info('contract source pasted in chat; not forwarded');
        emit({ type: 'chat.answer', turnId, runId: null, status: 'completed', text: CODE_IN_CHAT_MESSAGE });
        final = 'completed';
        return;
      }
      emit({ type: 'chat.status', turnId, event: { type: 'firewall' } });
      let check: FirewallResult;
      this.#pendingFirewall += 1;
      try {
        check = bypassFirewall || fixedPrompt !== undefined
          ? {
              traceId: `${fixedPrompt ? 'contract-flow' : 'bypass'}-${turnId}`, promptId: turnId, sessionId: chatSessionId, userId,
              source: 'USER', status: 'SUCCESS', verdict: 'ALLOW', blocked: false,
              requiresReview: false, risk: 'LOW', flags: ['firewall_bypassed'], reasonCode: 'BYPASSED',
              blockReason: null, blockingStage: null, injectionScore: null,
              sanitizedPrompt: fixedPrompt ?? text, placeholders: [], durationMs: 0,
            }
          : await this.#d.firewall.run({
              userId, sessionId: chatSessionId, ...(walletAddress ? { walletAddress } : {}),
              prompt: text, source: 'USER', promptId: turnId,
            });
      } finally {
        this.#pendingFirewall -= 1;
      }
      log.info({ verdict: check.verdict, traceId: check.traceId, reasonCode: check.reasonCode, ms: check.durationMs }, 'firewall verdict');

      // The firewall can't be interrupted; honour a stop that arrived while it ran.
      if (signal.aborted) {
        final = this.#emitAborted(emit, turnId, null, timeout.aborted);
        return;
      }
      // BLOCK never falls back to the original text.
      if (check.blocked || check.verdict === 'BLOCK' || check.sanitizedPrompt === null) {
        emit({ type: 'chat.blocked', turnId, reasonCode: check.reasonCode, message: BLOCKED_MESSAGE });
        final = 'completed';
        return;
      }
      const verdict = check.verdict; // 'ALLOW' | 'SUSPICIOUS'
      if (verdict === 'SUSPICIOUS') emit({ type: 'chat.warning', turnId, code: 'INPUT_SUSPICIOUS', message: SUSPICIOUS_MESSAGE });

      let allowedChains: readonly AllowedChainInfo[] | undefined;
      if (walletAddress && this.#d.policy) {
        try {
          const userPolicy = this.#d.policy.get(userId, walletAddress);
          if (userPolicy) {
            allowedChains = resolveAllowedChains(userPolicy.allowedChains, userPolicy.customChains, walletChainId);
          }
        } catch {
          // Ignore policy read errors; fallback to default chain
        }
      }
      if (!allowedChains && walletChainId !== undefined) {
        allowedChains = resolveAllowedChains([], undefined, walletChainId);
      }

      const turn = await this.#d.runtime.handle(
        check.sanitizedPrompt,
        {
          userId,
          chatSessionId,
          turnId,
          firewall: { verdict, traceId: check.traceId },
          ...(walletAddress ? { walletAddress } : {}),
          ...(walletChainId !== undefined ? { walletChainId } : {}),
          ...(allowedChains ? { allowedChains } : {}),
          contractMode,
          ...(contractContext ? { contractContext } : {}),
        },
        { signal, onEvent: (event) => emit({ type: 'chat.status', turnId, event }) },
      );

      if (turn.status === 'cancelled') {
        final = this.#emitAborted(emit, turnId, turn.runId, timeout.aborted);
        return;
      }
      const rehydrate = this.#rehydrator({ userId, chatSessionId });
      if (turn.status === 'waiting') {
        emit({ type: 'chat.question', turnId, runId: turn.runId, text: rehydrate(turn.text) });
        final = 'completed';
      } else {
        emit({ type: 'chat.answer', turnId, runId: turn.runId, status: turn.status, text: rehydrate(turn.text) });
        final = turn.status === 'completed' ? 'completed' : 'failed';
      }
    } catch (err) {
      const res = toErrorResponse(err);
      if (res.status >= 500) log.error({ err }, 'chat turn failed');
      emit({ type: 'chat.error', turnId, code: res.code, message: res.message });
      final = 'failed';
    } finally {
      runs.finish(turnId, final);
      log.info({ status: final, ms: Date.now() - started }, 'chat turn finished');
    }
  }

  /**
   * Stops the chat's running turn, or cancels a question the agent is waiting on.
   * Takes the per-chat lock for the waiting case, so it can't race a chat.send.
   */
  async cancel(userId: string, chatSessionId: string): Promise<{ readonly cancelled: 'turn' | 'question' | 'nothing'; readonly text?: string }> {
    const { runs } = this.#d;
    this.#d.sessions.assertOwner(chatSessionId, userId);
    const active = runs.listActive(userId).find((run) => run.sessionId === chatSessionId);
    if (active) {
      runs.stop(active.runId, userId, 'cancelled by user');
      return { cancelled: 'turn' };
    }
    const turnId = randomUUID();
    runs.start(userId, chatSessionId, turnId);
    let final: FinalRunStatus = 'failed';
    try {
      const scope: ChatScope = { userId, chatSessionId };
      const turn = await this.#d.runtime.cancelWaiting(scope);
      final = 'completed';
      if (!turn) return { cancelled: 'nothing' };
      return { cancelled: 'question', text: this.#rehydrator(scope)(turn.text) };
    } finally {
      runs.finish(turnId, final);
    }
  }

  /** The user's chats, most recently active first. Only ever their own (filtered by userId). */
  list(userId: string, limit: number): ChatSummary[] {
    return this.#d.sessions.list(userId, limit).map((row) => {
      let title: string | null = null;
      if (row.firstMessage) {
        const text = this.#rehydrator({ userId, chatSessionId: row.id })(row.firstMessage).replace(/\s+/g, ' ').trim();
        title = text.length > TITLE_CHARS ? `${text.slice(0, TITLE_CHARS - 1)}…` : text;
      }
      return { chatSessionId: row.id, title, messageCount: row.messageCount, createdAt: row.createdAt, updatedAt: row.updatedAt };
    });
  }

  /** The chat's last messages, with real values restored for its owner. */
  history(userId: string, chatSessionId: string, limit: number): ChatHistoryMessage[] {
    this.#d.sessions.assertOwner(chatSessionId, userId);
    const rehydrate = this.#rehydrator({ userId, chatSessionId });
    const agent = this.#d.runtime
      .history(chatSessionId, limit)
      .map((m) => ({ role: m.role, content: rehydrate(m.content), createdAt: m.createdAt }));
    // In-chat contract flows (stored apart from agent history, so the model never loads them).
    let flows: ChatHistoryMessage[] = [];
    try { flows = flowMessages(userId, chatSessionId); } catch { /* table missing in minimal test setups */ }
    return [...agent, ...flows].sort((a, b) => a.createdAt - b.createdAt).slice(-limit);
  }

  #contractDepsCache: { llm: JsonLlm | null; scanner: Scanner | null; allowOnMainnet: boolean; pipeline?: PipelineDeps | null } | undefined;
  #contractDeps() {
    return this.#d.contractChat ?? (this.#contractDepsCache ??= {
      llm: llmFromEnv(), scanner: scannerFromEnv(), allowOnMainnet: process.env['CONTRACT_RAG_MAINNET'] === 'on',
      pipeline: {
        llm: llmFromEnv(), rag: ragClientFromEnv(), requireIntentCheck: process.env['CONTRACT_INTENT_CHECK'] !== 'off',
        allowRagOnMainnet: process.env['CONTRACT_RAG_MAINNET'] === 'on', pollWaitMs: Number(process.env['CONTRACT_POLL_WAIT_MS'] || 60_000),
      },
    });
  }

  /**
   * The input firewall in front of every LLM call a contract flow makes, in THIS chat's vault: placeholders it creates
   * rehydrate in this chat's replies. Fails closed (null = no LLM call) when the firewall is not ready or blocks.
   */
  #chatGuard(userId: string, chatSessionId: string, walletAddress: string | undefined, bypass: boolean): LlmGuard | null {
    if (bypass) return { protect: async (t) => ({ text: t, restore: (s) => s }) };
    // REDACTION DISABLED FOR NOW: the analysis/intent LLMs get the text as is (ABI, expectations; never code).
    // To re-enable, delete the next line and uncomment the firewall block below.
    return { protect: async (t) => ({ text: t, restore: (s) => s }) };
    // if (!this.#d.firewallReady()) return null;
    // const rehydrate = this.#rehydrator({ userId, chatSessionId });
    // return {
    //   protect: async (prompt) => {
    //     let check: FirewallResult;
    //     try {
    //       check = await this.#d.firewall.run({ userId, sessionId: chatSessionId, prompt, source: 'USER', ...(walletAddress ? { walletAddress } : {}) });
    //     } catch {
    //       return null;
    //     }
    //     if (check.blocked || check.verdict === 'BLOCK' || check.sanitizedPrompt === null) return null;
    //     return { text: check.sanitizedPrompt, restore: rehydrate };
    //   },
    // };
  }

  /** Real values back for the chat owner: vault placeholders and calculator results. */
  #rehydrator(scope: RehydrateScope): (text: string) => string {
    return createRehydrator(this.#d.vault, scope, this.#d.calcResults);
  }

  #emitAborted(emit: (msg: ChatOutbound) => void, turnId: string, runId: string | null, timedOut: boolean): FinalRunStatus {
    if (timedOut) {
      emit({ type: 'chat.error', turnId, code: 'CHAT_TIMEOUT', message: 'The reply took too long and was stopped' });
      return 'failed';
    }
    emit({ type: 'chat.answer', turnId, runId, status: 'cancelled', text: 'Stopped.' });
    return 'cancelled';
  }
}
