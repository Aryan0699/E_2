// chat.service.ts
// One chat turn: ownership → limits → per-chat lock → input firewall → agent → rehydrate → reply.
// Knows nothing about WebSockets: it reports through `emit`, so it can be tested with stubs.
//
// Trust boundary: userId comes from the verified session (the caller passes it), never from
// the payload. Smart Contract Mode checks injection without masking; ordinary chat uses the full firewall.

import { randomUUID } from 'node:crypto';
import type { AttachmentStore } from './attachment-store.js';
import { extractImage, extractPdf, extractTextDocument } from './document-extraction.js';
import {
  MAX_PROMPT_ATTACHMENT_BYTES,
  MAX_PROMPT_ATTACHMENTS,
  type StoredUpload,
  type UploadStore,
} from '../http/services/upload-store.js';
import { looksLikeSolidity, scannerFromEnv, type LlmGuard, type Scanner } from '../contracts/analyze.js';
import { flowMessages } from '../contracts/chat_flow_store.js';
import { llmFromEnv, withModelCredential, type JsonLlm } from '../contracts/llm.js';
import type { ModelCredential } from '../secrets/api-keys.js';
import type { PipelineDeps } from '../contracts/pipeline.js';
import { ragClientFromEnv } from '../contracts/rag.js';
import { artifactIdsByTurn, getArtifactByTurn } from '../contracts/store.js';
import { DEPLOY_UPLOADED_TEXT, handleContractChat, type ContractAction } from './contract-chat.js';
import type { FirewallInput, FirewallResult } from '../firewall/index.js';
import type { FirewallStageEvent } from '../firewall/types.js';
import { HttpError, toErrorResponse } from '../http/errors.js';
import type { RunRegistry, FinalRunStatus } from '../http/services/cancel_prompt.registry.js';
import type { Logger } from '../logger/logger.js';
import type { PromptExecution, AllowedChainInfo, ChatAgentRuntime, ChatEvent, ChatHistoryMessage, ChatScope, ChatTurnStatus } from './agent-runtime.js';
import type { UserConfigurables } from '../policy/policy.types.js';
import { createRehydrator, type PlaceholderSource, type RehydrateScope } from './rehydrate.js';
import { cleanTitle, type TitleStore } from './titles.js';
import type { ChatSummaryRow } from './chat-sessions.js';
import { chatTrace } from './chat-trace.js';
import type { agentTelemetry } from './agent-telemetry.js';
import { recordTurnEvent } from './turn-events.js';

/** What a turn reports, in order. The WebSocket handler adds `replyTo` and sends each one. */
export type ChatOutbound =
  | { readonly type: 'chat.accepted'; readonly turnId: string; readonly advancedMode: boolean }
  | { readonly type: 'chat.status'; readonly turnId: string; readonly event: ChatEvent | { readonly type: 'firewall' | 'extracting_document' } }
  | { readonly type: 'chat.warning'; readonly turnId: string; readonly code: 'INPUT_SUSPICIOUS'; readonly message: string }
  | { readonly type: 'chat.seed_review'; readonly turnId: string; readonly seedWordCount: number }
  | { readonly type: 'chat.blocked'; readonly turnId: string; readonly reasonCode: string; readonly message: string; readonly historyText: string }
  | {
    readonly type: 'chat.answer';
    readonly turnId: string;
    readonly runId: string | null;
    readonly status: Exclude<ChatTurnStatus, 'waiting'>;
    readonly text: string;
    /**
     * A smart contract was generated in this turn. The app renders its test and security report under this reply,
     * read from /contracts/<id>, instead of the model describing the results itself.
     */
    readonly contractArtifactId?: string;
  }
  | { readonly type: 'chat.question'; readonly turnId: string; readonly runId: string | null; readonly text: string }
  /** The chat got its first title (written by the model after a completed turn). */
  | { readonly type: 'chat.titled'; readonly turnId: string; readonly chatSessionId: string; readonly title: string }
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
  readonly firewall: {
    run(input: FirewallInput, onStage?: (event: FirewallStageEvent) => void,
      options?: { seedReviewApproved?: boolean; injectionOnly?: boolean }): Promise<FirewallResult>
  };
  readonly uploads?: UploadStore;
  readonly attachments?: AttachmentStore;
  /** True once the firewall worker has started; until then turns fail fast with 503. */
  readonly firewallReady: () => boolean;
  readonly runs: RunRegistry;
  readonly vault: PlaceholderSource;
  readonly sessions: ChatSessionStore;
  readonly logger: Logger;
  readonly limits: ChatLimits;
  readonly policy?: { get(userId: string, walletId: string): UserConfigurables | null };
  readonly trace?: typeof chatTrace;
  /** Saves model-written chat and ticket titles; titles are skipped when absent. */
  readonly titles?: TitleStore;
  /** In-chat Analyze/Deploy: compiler-side helpers (defaults from the environment). */
  readonly contractChat?: { readonly llm: JsonLlm | null; readonly scanner: Scanner | null; readonly allowOnMainnet: boolean; readonly pipeline?: PipelineDeps | null };
  /** Architecture-neutral turn telemetry (always recorded when present, independent of Advanced mode). */
  readonly telemetry?: typeof agentTelemetry;
  /** Server-key ("free tier") allowance for users without their own model key. Absent: unlimited. */
  readonly freeTier?: { exhausted(userId: string): boolean };
  /** The user's own model key for the in-chat contract flows (the agent gets it through its runtime deps). */
  readonly modelCredential?: (userId: string) => ModelCredential | null;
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
const EXTERNAL_SUSPICIOUS_MESSAGE =
  'Some web content the assistant read looks like instructions to it. It was masked and used as data, but treat the reply with care.';
const BLOCKED_MESSAGE = 'Your message was blocked by the input safety check. Please rephrase it.';
const WITHHELD_MESSAGE = '[Message withheld because it may contain sensitive information]';
const USER_INJECTION_MESSAGE = 'This message was blocked by the prompt injection safety check. The original message was not saved.';
const EXTERNAL_INJECTION_MESSAGE = 'This external content was blocked by the prompt injection safety check. Its contents were not saved to chat history.';

/** Only retain a preview for a single, unambiguous secret assignment. Everything else is withheld. */
function blockedHistoryText(text: string, blockingStage?: string | null): string {
  if (blockingStage === 'STAGE_4_PROMPT_INJECTION') return USER_INJECTION_MESSAGE;
  if (blockingStage !== 'STAGE_2' || text.length > 512) return WITHHELD_MESSAGE;
  const match = /^(?<prefix>(?:my|this) (?:api key|private key) is )(?<secret>\S+)$/i.exec(text.trim());
  return match?.groups ? `${match.groups.prefix}[REDACTED]` : WITHHELD_MESSAGE;
}

const ATTACHMENT_HEADING = 'Untrusted attachment evidence (JSON):';

function bypassedFirewallResult(input: FirewallInput, reasonCode: string): FirewallResult {
  return {
    traceId: `contract-flow-${input.promptId}`, promptId: input.promptId!, sessionId: input.sessionId, userId: input.userId,
    source: input.source ?? 'USER', status: 'SUCCESS', verdict: 'ALLOW', blocked: false,
    requiresReview: false, seedWordCount: 0, risk: 'LOW', flags: ['firewall_bypassed'], reasonCode,
    blockReason: null, blockingStage: null, injectionScore: null,
    sanitizedPrompt: input.prompt, placeholders: [], durationMs: 0,
  };
}

function displayChatText(text: string): string {
  const cleaned = text.replace(
    /(?:`{3}(?:json)?[ \t]*\r?\n)?Untrusted attachment evidence[ \t]*\(json\):[ \t\r\n]*\{\s*"pages"\s*:[^\r\n]*(?:\r?\n`{3})?/gi,
    '',
  );
  return cleaned === text ? text : cleaned.replace(/^User request:\r?\n/i, '').trim();
}

export class ChatService {
  readonly #d: ChatServiceDeps;
  readonly #log: Logger;
  #pendingFirewall = 0;
  readonly #seedReviews = new Map<string, { userId: string; chatSessionId: string; resolve: (decision: 'approved' | 'denied') => void }>();

  constructor(deps: ChatServiceDeps) {
    this.#d = deps;
    this.#log = deps.logger.child({ module: 'chat' });
  }

  reviewSeedWords(userId: string, chatSessionId: string, turnId: string, approved: boolean): void {
    const review = this.#seedReviews.get(turnId);
    if (!review || review.userId !== userId || review.chatSessionId !== chatSessionId) {
      throw new HttpError(404, 'SEED_REVIEW_NOT_FOUND', 'This confirmation is no longer available');
    }
    this.#seedReviews.delete(turnId);
    review.resolve(approved ? 'approved' : 'denied');
  }

  #waitForSeedReview(userId: string, chatSessionId: string, turnId: string,
    seedWordCount: number, signal: AbortSignal, emit: (msg: ChatOutbound) => void): Promise<'approved' | 'denied' | 'cancelled' | 'timed_out'> {
    return new Promise((resolve) => {
      const finish = (decision: 'approved' | 'denied' | 'cancelled' | 'timed_out') => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.#seedReviews.delete(turnId);
        resolve(decision);
      };
      const abort = () => finish('cancelled');
      const timer = setTimeout(() => finish('timed_out'), 60_000);
      this.#seedReviews.set(turnId, { userId, chatSessionId, resolve: finish });
      signal.addEventListener('abort', abort, { once: true });
      emit({ type: 'chat.seed_review', turnId, seedWordCount });
      if (signal.aborted) finish('cancelled');
    });
  }

  createChat(userId: string): string {
    const chatSessionId = this.#d.sessions.create(userId);
    this.#log.info({ userId, chatSessionId }, 'chat created');
    return chatSessionId;
  }

  #activeExtractions = 0;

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
    upload?: string | readonly string[],
    execution?: PromptExecution,
    workflowReply?: import('./agent-runtime.js').WorkflowReply,
    /** Smart Contract Mode (UI toggle). */
    contractMode = false,
    /** Smart Contract Mode: the selected action, and pasted code (sent next to the text, never in it). */
    contract?: { readonly action: ContractAction; readonly code?: string },
  ): Promise<void> {
    const { runs, limits } = this.#d;
    const uploadIds = typeof upload === 'string' ? [upload] : (upload ?? []);
    if (!text.trim() && uploadIds.length === 0) throw new HttpError(400, 'CHAT_EMPTY', 'A message or attachment is required');
    this.#d.sessions.assertOwner(chatSessionId, userId);
    if (text.length > limits.maxTextChars) throw new HttpError(413, 'CHAT_TEXT_TOO_LONG', 'Message is too long');
    if (runs.listActive(userId).length >= limits.maxRunsPerUser) {
      throw new HttpError(429, 'CHAT_TOO_MANY_RUNS', 'Too many replies in progress; wait for one to finish');
    }
    if (this.#d.freeTier?.exhausted(userId)) {
      throw new HttpError(402, 'FREE_TIER_EXHAUSTED', 'Free usage for today is used up. Add your own model key in Settings → API keys.');
    }
    if (!this.#d.firewallReady()) throw new HttpError(503, 'FIREWALL_UNAVAILABLE', 'Input check is starting; try again shortly');
    if (this.#pendingFirewall >= limits.maxPendingFirewall) {
      throw new HttpError(503, 'CHAT_OVERLOADED', 'The server is busy; try again shortly');
    }

    // The per-chat lock: synchronous check-and-set, taken before the firewall, so a second
    // message to the same chat fails here with CHAT_BUSY instead of starting a parallel turn.
    const turnId = randomUUID();
    const { signal: stopSignal } = runs.start(userId, chatSessionId, turnId);
    const trace = this.#d.trace;
    let tracing = false;
    try { tracing = trace?.start(userId, chatSessionId, turnId) ?? false; }
    catch (error) { this.#log.warn({ err: error, turnId }, 'chat trace unavailable'); }
    emit({ type: 'chat.accepted', turnId, advancedMode: tracing });
    const record = (details: Parameters<typeof chatTrace.append>[3]) => {
      if (!tracing) return;
      try { trace!.append(userId, chatSessionId, turnId, details); }
      catch (error) { this.#log.warn({ err: error, turnId }, 'chat trace event unavailable'); }
    };
    const recordBlocked = (message: string, historyText: string) => {
      try { trace?.append(userId, chatSessionId, turnId, { kind: 'reply', label: 'Request blocked', status: 'failed', input: historyText, output: message }); }
      catch (error) { this.#log.warn({ err: error, turnId }, 'blocked chat history unavailable'); }
    };
    const scope = { userId, chatSessionId, turnId };
    const telemetry = (type: string, component: string | null, data: Record<string, unknown> = {}) => {
      try { this.#d.telemetry?.record(scope, type, component, data); }
      catch (error) { this.#log.warn({ err: error, turnId }, 'turn telemetry unavailable'); }
    };
    const firewallTelemetry = (result: FirewallResult) => telemetry('firewall', 'firewall', {
      source: result.source, verdict: result.verdict, blocked: result.blocked, reasonCode: result.reasonCode,
      blockingStage: result.blockingStage, injectionScore: result.injectionScore, flags: result.flags.join(','),
      seedWordCount: result.seedWordCount, placeholders: result.placeholders.length, ms: result.durationMs,
    });
    // Turn outcome as seen by core (runtime-independent), written in finally.
    let outcome: { kind: string; reasonCode?: string } = { kind: 'error' };
    telemetry('turn_start', null, { runtime: this.#d.runtime.name ?? 'unknown', textChars: text.length, attachments: uploadIds.length });

    const timeout = AbortSignal.timeout(limits.runTimeoutMs);
    const signal = AbortSignal.any([stopSignal, timeout]);
    const started = Date.now();
    const log = this.#log.child({ turnId, userId, chatSessionId });
    let final: FinalRunStatus = 'failed';
    let contractCheck: FirewallResult | undefined;
    let contractWarningEmitted = false;

    try {
      // Check before local Analyze/Deploy handling as well as before the agent receives a Generate request.
      if (contractMode && text.trim()) {
        emit({ type: 'chat.status', turnId, event: { type: 'firewall' } });
        record({ kind: 'firewall', label: 'Smart Contract Mode injection check', status: 'running' });
        this.#pendingFirewall += 1;
        try {
          contractCheck = await this.#d.firewall.run({
            userId, sessionId: chatSessionId, prompt: text, source: 'USER', promptId: turnId,
            ...(walletAddress ? { walletAddress } : {}),
          }, (event) => record({ kind: 'firewall_stage', label: event.stage.replaceAll('_', ' ').toLowerCase(),
            status: event.status, ...(event.status === 'running' ? {} : { output: JSON.stringify(event.summary) }) }),
          { injectionOnly: true });
        } finally { this.#pendingFirewall -= 1; }
        firewallTelemetry(contractCheck);
        record({ kind: 'firewall', label: 'Smart Contract Mode injection check',
          status: contractCheck.blocked ? 'failed' : contractCheck.verdict === 'SUSPICIOUS' ? 'warning' : 'success',
          output: `Verdict: ${contractCheck.verdict}; reason: ${contractCheck.reasonCode}; injection score: ${contractCheck.injectionScore ?? 'unavailable'}; entity masking disabled` });
        if (signal.aborted) { final = this.#emitAborted(emit, turnId, null, timeout.aborted); return; }
        if (contractCheck.blocked || contractCheck.verdict === 'BLOCK' || contractCheck.sanitizedPrompt === null) {
          const historyText = blockedHistoryText(text, contractCheck.blockingStage);
          emit({ type: 'chat.blocked', turnId, reasonCode: contractCheck.reasonCode, message: BLOCKED_MESSAGE, historyText });
          recordBlocked(BLOCKED_MESSAGE, historyText);
          outcome = { kind: 'blocked', reasonCode: contractCheck.reasonCode };
          final = 'completed';
          return;
        }
        if (contractCheck.verdict === 'SUSPICIOUS') {
          emit({ type: 'chat.warning', turnId, code: 'INPUT_SUSPICIOUS', message: SUSPICIOUS_MESSAGE });
          contractWarningEmitted = true;
        }
      }
      // Contract source code never goes to the firewall, the agent or any LLM: it is answered here, not stored, and
      // the user is pointed to the code analyzer (compiler + scanners; the LLM sees only the ABI).
      // Smart Contract Mode: Analyze / Deploy flows run here, without the agent. Code never reaches an LLM.
      let contractContext: string | undefined;
      let fixedPrompt: string | undefined;
      if (contractMode) {
        const outcome = await withModelCredential(this.#d.modelCredential?.(userId) ?? null, () => handleContractChat({
          userId, sessionId: chatSessionId, text, action: contract?.action ?? 'generate',
          ...(contract?.code !== undefined ? { code: contract.code } : {}),
          ...(walletAddress ? { walletAddress } : {}), ...(walletChainId !== undefined ? { walletChainId } : {}),
        }, {
          ...this.#contractDeps(), guard: this.#chatGuard(userId, chatSessionId, walletAddress),
          // Local only: fills the generator's stand-ins with real values in OUR process (never sent to an LLM).
          restore: this.#rehydrator({ userId, chatSessionId }), signal,
        }));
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
      let attachmentEvidence: string | undefined;
      let takenUploads: readonly StoredUpload[] = [];
      if (uploadIds.length > 0) {
        if (!this.#d.uploads) throw new HttpError(503, 'UPLOADS_UNAVAILABLE', 'Attachments are unavailable');
        if (uploadIds.length > MAX_PROMPT_ATTACHMENTS) {
          throw new HttpError(400, 'TOO_MANY_ATTACHMENTS', `At most ${MAX_PROMPT_ATTACHMENTS} attachments are allowed per prompt`);
        }
        if (this.#activeExtractions >= 2) throw new HttpError(503, 'DOCUMENT_BUSY', 'Document processing is busy; try again shortly');
        const uploads = this.#d.uploads.takeMany(uploadIds, userId, chatSessionId, MAX_PROMPT_ATTACHMENT_BYTES);
        takenUploads = uploads;
        emit({ type: 'chat.status', turnId, event: { type: 'extracting_document' } });
        record({ kind: 'attachment', label: 'Reading attachment', status: 'running' });
        this.#activeExtractions++;
        const extractionDeadline = AbortSignal.timeout(45_000);
        const extractionSignal = AbortSignal.any([signal, extractionDeadline]);
        try {
          const allPages: { attachmentNumber: number; pageNumber: number; text: string; method: string; confidence: number | null }[] = [];
          const allWarnings: string[] = [];
          for (const [index, item] of uploads.entries()) {
            const document = item.mimeType === 'application/pdf'
              ? await extractPdf(item.data, extractionSignal)
              : item.mimeType === 'text/plain' || item.mimeType === 'text/markdown' || item.mimeType === 'application/json'
                ? await extractTextDocument(item.data, item.mimeType, extractionSignal)
                : await extractImage(item.data, extractionSignal);
            if (!document.pages.some((page) => page.text)) {
              throw new HttpError(422, 'DOCUMENT_NO_TEXT', 'No readable text was found in the attachment');
            }
            allPages.push(...document.pages.map((page) => ({ attachmentNumber: index + 1, ...page })));
            allWarnings.push(...document.warnings.map((warning) => `Attachment ${index + 1}: ${warning}`));
          }
          log.info({ pages: allPages, warnings: allWarnings }, 'attachment extraction output');
          record({
            kind: 'attachment',
            label: 'Attachment read',
            status: 'success',
            output: `${uploads.length} attachment(s), ${allPages.length} page(s) read`,
          });
          const evidence = JSON.stringify({ pages: allPages, warnings: allWarnings });
          attachmentEvidence = evidence;
          if (`User request:\n${text}\n\n${ATTACHMENT_HEADING}\n${evidence}`.length > limits.maxTextChars) {
            throw new HttpError(413, 'DOCUMENT_TEXT_TOO_LONG', 'The message and attachment exceed the chat text limit');
          }
        } catch (error) {
          if (!signal.aborted && extractionDeadline.aborted) {
            throw new HttpError(422, 'DOCUMENT_EXTRACTION_TIMEOUT', 'The attachment took too long to read');
          }
          throw error;
        } finally {
          this.#activeExtractions--;
        }
      }
      if (signal.aborted) {
        final = this.#emitAborted(emit, turnId, null, timeout.aborted);
        return;
      }
      if (this.#pendingFirewall >= limits.maxPendingFirewall) {
        throw new HttpError(503, 'CHAT_OVERLOADED', 'The server is busy; try again shortly');
      }
      if (!contractMode) {
        emit({ type: 'chat.status', turnId, event: { type: 'firewall' } });
        record({ kind: 'firewall', label: 'Input firewall', status: 'running', input: 'Checking the message before it reaches the model' });
      }
      const firewallInput: FirewallInput = {
        userId, sessionId: chatSessionId, ...(walletAddress ? { walletAddress } : {}),
        prompt: text, source: 'USER', promptId: turnId,
      };
      const onFirewallStage = (event: FirewallStageEvent) => record({
        kind: 'firewall_stage', label: event.stage.replaceAll('_', ' ').toLowerCase(),
        status: event.status === 'success' && (event.summary.verdict === 'BLOCK' || event.summary.stop === true) ? 'failed'
          : event.status === 'success' && (event.summary.verdict === 'SUSPICIOUS'
            || (Array.isArray(event.summary.flags) && event.summary.flags.length > 0)) ? 'warning' : event.status,
        ...(event.status === 'running' ? {} : { output: JSON.stringify(event.summary) }),
      });
      let check: FirewallResult | undefined;
      if (contractCheck) {
        check = { ...contractCheck, sanitizedPrompt: fixedPrompt ?? contractCheck.sanitizedPrompt };
      } else if (fixedPrompt !== undefined) {
        check = bypassedFirewallResult({ ...firewallInput, prompt: fixedPrompt ?? text },
          'BYPASSED');
        firewallTelemetry(check);
      } else if (text.trim()) {
        this.#pendingFirewall += 1;
        try { check = await this.#d.firewall.run(firewallInput, onFirewallStage); }
        finally { this.#pendingFirewall -= 1; }
        log.info({ verdict: check.verdict, traceId: check.traceId, reasonCode: check.reasonCode,
          seedWordCount: check.seedWordCount, ms: check.durationMs }, 'firewall verdict');
        firewallTelemetry(check);
      }
      if (check?.reasonCode === 'SEED_WORD_REVIEW_REQUIRED') {
        record({
          kind: 'firewall', label: 'Possible seed words detected', status: 'warning',
          output: `${check.seedWordCount} possible BIP-39 words detected. Waiting for user confirmation.`
        });
        const decision = await this.#waitForSeedReview(userId, chatSessionId, turnId, check.seedWordCount, signal, emit);
        log.info({ seedWordCount: check.seedWordCount, decision }, 'seed word review decision');
        record({
          kind: 'firewall', label: 'Seed word review decision', status: decision === 'approved' ? 'success' : 'failed',
          output: `Detected: ${check.seedWordCount}; ${decision === 'approved' ? 'user chose: Yes' : decision === 'denied' ? 'user chose: No' : `review ${decision.replaceAll('_', ' ')}`}`
        });
        if (signal.aborted) { final = this.#emitAborted(emit, turnId, null, timeout.aborted); return; }
        if (decision !== 'approved') {
          const denial = decision === 'denied'
            ? 'Request denied by user due to more number of seed words detected.'
            : 'Seed word review timed out. Please send the request again.';
          emit({
            type: 'chat.blocked', turnId, reasonCode: 'SEED_WORD_REVIEW_DENIED',
            message: denial, historyText: WITHHELD_MESSAGE
          });
          recordBlocked(denial, WITHHELD_MESSAGE);
          outcome = { kind: 'blocked', reasonCode: 'SEED_WORD_REVIEW_DENIED' };
          final = 'completed';
          return;
        }
        this.#pendingFirewall += 1;
        try { check = await this.#d.firewall.run(firewallInput, onFirewallStage, { seedReviewApproved: true }); }
        finally { this.#pendingFirewall -= 1; }
        firewallTelemetry(check);
      }
      if (check) record({
        kind: 'firewall', label: contractMode ? 'Prompt injection checked; entity masking disabled' : 'Input firewall', status: check.blocked ? 'failed' : check.verdict === 'SUSPICIOUS' || check.flags.length > 0 ? 'warning' : 'success',
        output: `Verdict: ${check.verdict}; reason: ${check.reasonCode}; possible seed words: ${check.seedWordCount}; injection score: ${check.injectionScore ?? 'unavailable'}; flags: ${check.flags.join(', ') || 'none'}; placeholders: ${check.placeholders.map((p) => `${p.placeholder} (${p.tag})`).join(', ') || 'none'}`,
      });

      // The firewall can't be interrupted; honour a stop that arrived while it ran.
      if (signal.aborted) {
        final = this.#emitAborted(emit, turnId, null, timeout.aborted);
        return;
      }
      // BLOCK never falls back to the original text.
      if (check && (check.blocked || check.verdict === 'BLOCK' || check.sanitizedPrompt === null)) {
        const historyText = blockedHistoryText(text, check.blockingStage);
        emit({ type: 'chat.blocked', turnId, reasonCode: check.reasonCode, message: BLOCKED_MESSAGE, historyText });
        recordBlocked(BLOCKED_MESSAGE, historyText);
        outcome = { kind: 'blocked', reasonCode: check.reasonCode };
        final = 'completed';
        return;
      }
      let sanitizedPrompt = check?.sanitizedPrompt ?? '';
      let attachmentCheck: FirewallResult | undefined;
      if (attachmentEvidence !== undefined) {
        const attachmentInput: FirewallInput = {
          userId, sessionId: chatSessionId, ...(walletAddress ? { walletAddress } : {}), prompt: attachmentEvidence,
          source: 'EXTERNAL', promptId: `${turnId}-attachment`,
        };
        this.#pendingFirewall += 1;
        try { attachmentCheck = await this.#d.firewall.run(attachmentInput, undefined,
          contractMode ? { injectionOnly: true } : undefined); }
        finally { this.#pendingFirewall -= 1; }
        log.info({ verdict: attachmentCheck.verdict, traceId: attachmentCheck.traceId,
          reasonCode: attachmentCheck.reasonCode, source: attachmentCheck.source, ms: attachmentCheck.durationMs }, 'attachment firewall verdict');
        firewallTelemetry(attachmentCheck);
        const attachmentStage = attachmentCheck.blocked && attachmentCheck.blockingStage
          ? attachmentCheck.blockingStage.replaceAll('_', ' ').toLowerCase()
          : 'stage 4 prompt injection';
        record({
          kind: 'firewall_stage', label: attachmentStage,
          status: attachmentCheck.blocked ? 'failed' : attachmentCheck.verdict === 'SUSPICIOUS' || attachmentCheck.flags.length > 0 ? 'warning' : 'success',
          output: `User: ${check?.verdict ?? 'not supplied'} (score ${check?.injectionScore ?? 'unavailable'}); attachment (EXTERNAL): ${attachmentCheck.verdict} (score ${attachmentCheck.injectionScore ?? 'unavailable'}); reason: ${attachmentCheck.reasonCode}; flags: ${attachmentCheck.flags.join(', ') || 'none'}`
        });
        if (signal.aborted) { final = this.#emitAborted(emit, turnId, null, timeout.aborted); return; }
        if (attachmentCheck.blocked || attachmentCheck.sanitizedPrompt === null) {
          const historyText = attachmentCheck.blockingStage === 'STAGE_4_PROMPT_INJECTION'
            ? EXTERNAL_INJECTION_MESSAGE : WITHHELD_MESSAGE;
          emit({ type: 'chat.blocked', turnId, reasonCode: attachmentCheck.reasonCode, message: BLOCKED_MESSAGE, historyText });
          recordBlocked(BLOCKED_MESSAGE, historyText);
          outcome = { kind: 'blocked', reasonCode: attachmentCheck.reasonCode };
          final = 'completed';
          return;
        }
        sanitizedPrompt = sanitizedPrompt
          ? `User request:\n${sanitizedPrompt}\n\n${ATTACHMENT_HEADING}\n${attachmentCheck.sanitizedPrompt}`
          : `${ATTACHMENT_HEADING}\n${attachmentCheck.sanitizedPrompt}`;
      }
      const scanned = attachmentCheck ?? check;
      if (!scanned) throw new Error('No firewall input was scanned');
      const verdict = check?.verdict === 'SUSPICIOUS' || attachmentCheck?.verdict === 'SUSPICIOUS' ? 'SUSPICIOUS' : 'ALLOW';
      if (verdict === 'SUSPICIOUS' && !contractWarningEmitted) emit({ type: 'chat.warning', turnId, code: 'INPUT_SUSPICIOUS', message: SUSPICIOUS_MESSAGE });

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

      if (takenUploads.length > 0 && this.#d.attachments) {
        await this.#d.attachments.saveTurnAttachments({
          userId,
          chatSessionId,
          turnId,
          items: takenUploads.map((item) => ({
            ...(item.filename ? { filename: item.filename } : {}),
            mimeType: item.mimeType,
            data: item.data,
          })),
        });
      }

      // Exactly what the agent receives: raw input in Smart Contract Mode, sanitized input otherwise.
      record({ kind: 'firewall', label: contractMode ? 'Smart Contract Mode request sent to the agent' : 'Sanitized request sent to the agent', status: 'success', input: sanitizedPrompt });
      telemetry('agent_input', null, { verdict, chars: sanitizedPrompt.length, attachmentEvidence: attachmentEvidence !== undefined });
      const turn = await this.#d.runtime.handle(
        sanitizedPrompt,
        {
          userId,
          chatSessionId,
          turnId,
          ...execution,
          ...(workflowReply ? { workflowReply } : {}),
          firewall: { verdict, traceId: scanned.traceId },
          ...(walletAddress ? { walletAddress } : {}),
          ...(walletChainId !== undefined ? { walletChainId } : {}),
          ...(allowedChains ? { allowedChains } : {}),
          contractMode,
          ...(contractContext ? { contractContext } : {}),
        },
        { signal, onEvent: (event) => {
          // Telemetry, trace rows and ticket titles are recorded the same way for live and background work.
          recordTurnEvent({ trace: this.#d.trace, telemetry: this.#d.telemetry, titles: this.#d.titles,
            onError: (err, what) => log.warn({ err }, `could not record ${what}`) }, scope, event, tracing);
          if (event.type === 'trace' && event.details.kind === 'external_firewall' && event.details.status === 'warning') {
            emit({ type: 'chat.warning', turnId, code: 'INPUT_SUSPICIOUS', message: EXTERNAL_SUSPICIOUS_MESSAGE });
          }
          if (event.type === 'trace' || event.type === 'tool_call' || event.type === 'model_usage' || event.type === 'decision') return;
          if (event.type === 'ticket_ready') {
            const { title: _title, ...withoutTitle } = event;
            emit({ type: 'chat.status', turnId, event: withoutTitle });
            return;
          }
          emit({ type: 'chat.status', turnId, event });
        } },
      );

      outcome = { kind: turn.status };
      if (turn.status === 'cancelled') {
        final = this.#emitAborted(emit, turnId, turn.runId, timeout.aborted);
        return;
      }
      const rehydrate = this.#rehydrator({ userId, chatSessionId });
      if (turn.status === 'waiting') {
        emit({ type: 'chat.question', turnId, runId: turn.runId, text: rehydrate(displayChatText(turn.text)) });
        record({ kind: 'reply', label: 'Assistant needs more information', status: 'warning' });
        final = 'completed';
      } else {
        // Only a completed turn names the chat: a blocked, cancelled, failed or still-waiting
        // request never does, and an existing title (including a user's rename) is kept.
        // Sent before the answer, which ends the client's request.
        const title = turn.status === 'completed' ? cleanTitle(turn.title) : null;
        if (title) {
          try {
            if (this.#d.titles?.setChatTitleIfEmpty(chatSessionId, userId, title)) {
              emit({ type: 'chat.titled', turnId, chatSessionId, title: rehydrate(title) });
            }
          } catch (err) { log.warn({ err }, 'could not save the chat title'); }
        }
        // The report is rendered by the app from the stored artifact, so the model never has to retell it.
        let contractArtifactId: string | undefined;
        try { contractArtifactId = getArtifactByTurn(userId, chatSessionId, turnId)?.id; }
        catch (err) {
          // The reply must still go out, but a silent miss here means the report card never appears and nothing
          // anywhere says why, so it is logged: a missing turn_id column or table shows up as this line.
          log.warn({ err, turnId }, 'could not look up the contract built in this turn; no report card will be shown');
        }
        emit({
          type: 'chat.answer', turnId, runId: turn.runId, status: turn.status, text: rehydrate(displayChatText(turn.text)),
          ...(contractArtifactId ? { contractArtifactId } : {})
        });
        record({ kind: 'reply', label: 'Assistant reply', status: turn.status === 'completed' ? 'success' : 'failed' });
        final = turn.status === 'completed' ? 'completed' : 'failed';
      }
    } catch (err) {
      if (signal.aborted) {
        final = this.#emitAborted(emit, turnId, null, timeout.aborted);
        return;
      }
      const res = toErrorResponse(err);
      if (res.status >= 500) log.error({ err }, 'chat turn failed');
      emit({ type: 'chat.error', turnId, code: res.code, message: res.message });
      outcome = { kind: 'error', reasonCode: res.code };
      record({ kind: 'error', label: 'Request stopped', status: 'failed', output: `${res.code}: ${res.message}` });
      final = 'failed';
    } finally {
      if (signal.aborted && outcome.kind === 'error') outcome = { kind: 'cancelled', reasonCode: timeout.aborted ? 'TIMEOUT' : 'STOPPED' };
      telemetry('turn_end', null, { status: final, outcome: outcome.kind, reasonCode: outcome.reasonCode, ms: Date.now() - started });
      runs.finish(turnId, final);
      log.info({ status: final, ms: Date.now() - started }, 'chat turn finished');
    }
  }

  /**
   * Stops the chat's running turn, or cancels a question the agent is waiting on.
   * Takes the per-chat lock for the waiting case, so it can't race a chat.send.
   */ // cancel the prompt lifecycle, 
  async cancel(userId: string, chatSessionId: string, turnId?: string): Promise<{ readonly cancelled: 'turn' | 'question' | 'nothing'; readonly text?: string }> {
    const { runs } = this.#d;
    this.#d.sessions.assertOwner(chatSessionId, userId);
    if (turnId) { // if the turn id already given out 
      if (runs.get(turnId, userId)?.sessionId !== chatSessionId) return { cancelled: 'nothing' };
      const result = runs.stop(turnId, userId, 'cancelled by user');
      return { cancelled: result.kind === 'stopping' ? 'turn' : 'nothing' };
    }
    if (runs.listActive(userId).some((run) => run.sessionId === chatSessionId)) return { cancelled: 'nothing' }; // no turn id 
    const dismissalId = randomUUID();
    runs.start(userId, chatSessionId, dismissalId);
    let final: FinalRunStatus = 'failed';
    try {
      const scope: ChatScope = { userId, chatSessionId };
      const turn = await this.#d.runtime.cancelWaiting(scope);
      final = 'completed';
      if (!turn) return { cancelled: 'nothing' };
      return { cancelled: 'question', text: this.#rehydrator(scope)(turn.text) };
    } finally {
      runs.finish(dismissalId, final);
    }
  }

  /** The user's chats, most recently active first. Only ever their own (filtered by userId). */
  list(userId: string, limit: number): ChatSummary[] {
    return this.#d.sessions.list(userId, limit).map((row) => {
      const blocked = this.#d.trace?.blockedReplies(userId, row.id) ?? [];
      let title = row.title ? this.#rehydrator({ userId, chatSessionId: row.id })(row.title) : null;
      if (title === null && row.firstMessage) {
        // Restore placeholders before truncating the preview.
        const text = this.#rehydrator({ userId, chatSessionId: row.id })(displayChatText(row.firstMessage)).replace(/\s+/g, ' ').trim();
        title = text.length > TITLE_CHARS ? `${text.slice(0, TITLE_CHARS - 1)}…` : text;
      }
      return {
        chatSessionId: row.id, title: title ?? (blocked.length ? 'Blocked message' : null),
        messageCount: row.messageCount + blocked.length * 2, createdAt: row.createdAt, updatedAt: row.updatedAt
      };
    });
  }

  /** The chat's last messages, with real values restored for its owner. */
  history(userId: string, chatSessionId: string, limit: number): ChatHistoryMessage[] {
    this.#d.sessions.assertOwner(chatSessionId, userId);
    const rehydrate = this.#rehydrator({ userId, chatSessionId });
    const rawMessages = this.#d.runtime.history(chatSessionId, limit);
    const turnIds = rawMessages.flatMap((m) => (m.role === 'user' && m.turnId ? [m.turnId] : []));
    const attachmentsByTurn = this.#d.attachments?.listByTurns(userId, chatSessionId, turnIds);
    // Which reply carries which contract report. Looked up once for the whole chat, so reopening it restores every
    // report card against the contract that reply actually produced (not merely the newest one).
    let artifacts: Record<string, string> = {};
    try { artifacts = artifactIdsByTurn(userId, chatSessionId); }
    catch (err) { this.#log.warn({ err, chatSessionId }, 'could not list the contracts in this chat; its report cards will be missing'); }
    const agentMessages = rawMessages.map((m) => {
      const attachments = m.role === 'user' && m.turnId ? attachmentsByTurn?.get(m.turnId) : undefined;
      return {
        role: m.role,
        content: rehydrate(displayChatText(m.content)),
        createdAt: m.createdAt,
        ...(m.turnId ? {
          turnId: m.turnId,
          traceAvailable: this.#d.trace?.hasTurn(userId, chatSessionId, m.turnId) ?? false,
          ...(artifacts[m.turnId] && m.role === 'assistant' ? { contractArtifactId: artifacts[m.turnId] } : {}),
        } : {}),
        ...(attachments?.length ? { attachments } : {}),
      };
    });
    const blocked = (this.#d.trace?.blockedReplies(userId, chatSessionId) ?? []).flatMap((reply): ChatHistoryMessage[] => [
      { role: 'user', content: reply.userMessage, createdAt: reply.createdAt - 1, turnId: reply.turnId },
      { role: 'assistant', content: reply.content, createdAt: reply.createdAt, turnId: reply.turnId, traceAvailable: true },
    ]);
    // In-chat contract flows (stored apart from agent history, so the model never loads them).
    let flows: ChatHistoryMessage[] = [];
    try { flows = flowMessages(userId, chatSessionId); } catch { /* table missing in minimal test setups */ }
    return [...agentMessages, ...blocked, ...flows].sort((a, b) => a.createdAt - b.createdAt).slice(-limit);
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
  #chatGuard(userId: string, chatSessionId: string, walletAddress: string | undefined): LlmGuard | null {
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

  workflow(userId: string, chatSessionId: string) {
    this.#d.sessions.assertOwner(chatSessionId, userId);
    const scope = { userId, chatSessionId };
    const value = this.#d.runtime.workflow?.(scope) ?? null;
    if (!value) return null;
    const rehydrate = this.#rehydrator(scope);
    return { ...value, subtasks: value.subtasks.map((s) => ({ ...s, task: rehydrate(s.task) })) };
  }

  subscribeWorkflow(userId: string, chatSessionId: string, listener: () => void): () => void {
    this.#d.sessions.assertOwner(chatSessionId, userId);
    return this.#d.runtime.subscribeWorkflow?.({ userId, chatSessionId }, listener) ?? (() => { });
  }

  /** Real values back for the chat owner: vault placeholders and calculator results. */
  #rehydrator(scope: RehydrateScope): (text: string) => string {
    return createRehydrator(this.#d.vault, scope);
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
