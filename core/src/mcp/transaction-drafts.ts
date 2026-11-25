import { randomUUID } from "node:crypto";

import type { CallHost } from "./host_context.js";
import { ToolError } from "./utils/errors.js";

type DraftScope = CallHost & {
  turnId: string;
  walletAddress: string;
  walletChainId: number;
};

export function hasDraftScope(host: CallHost | undefined): host is DraftScope {
  return Boolean(host?.turnId && host.walletAddress && host.walletChainId !== undefined);
}

interface NativeTransfer {
  readonly kind: "native_transfer";
  readonly to: string;
  readonly value: string;
  readonly data: "0x";
}

interface TransactionDraft {
  readonly scope: DraftScope;
  readonly expiresAt: number;
  readonly steps: readonly NativeTransfer[];
}

const MAX_DRAFTS = 1_024;

/** One store per MCP host runtime. Each draft is a fixed snapshot for one signed-in chat turn. */
export function createTransactionDraftStore(ttlMs: number, now: () => number = Date.now) {
  const drafts = new Map<string, TransactionDraft>();

  function pruneExpired() {
    const currentTime = now();
    for (const [id, draft] of drafts) {
      if (draft.expiresAt <= currentTime) drafts.delete(id);
    }
  }

  const timer = setInterval(pruneExpired, ttlMs);
  timer.unref();

  return {
    create(scope: DraftScope, step: NativeTransfer): string {
      pruneExpired();
      if (drafts.size >= MAX_DRAFTS) {
        throw new ToolError("RATE_LIMITED", "Too many transaction drafts are active. Try again shortly.");
      }
      const id = randomUUID();
      drafts.set(id, {
        scope: { ...scope },
        expiresAt: now() + ttlMs,
        steps: Object.freeze([Object.freeze({ ...step })]),
      });
      return id;
    },

    load(id: string, scope: CallHost | undefined): readonly NativeTransfer[] {
      const draft = drafts.get(id);
      const expired = draft !== undefined && draft.expiresAt <= now();
      if (expired) drafts.delete(id);
      if (!draft || expired || !hasDraftScope(scope)
        || draft.scope.userId !== scope.userId || draft.scope.chatSessionId !== scope.chatSessionId
        || draft.scope.turnId !== scope.turnId || draft.scope.walletChainId !== scope.walletChainId
        || draft.scope.walletAddress.toLowerCase() !== scope.walletAddress.toLowerCase()) {
        throw new ToolError("DRAFT_NOT_FOUND", "No active transaction draft with that ID for this turn.");
      }
      return draft.steps;
    },

    close() {
      clearInterval(timer);
      drafts.clear();
    },
  };
}

export type TransactionDraftStore = ReturnType<typeof createTransactionDraftStore>;
