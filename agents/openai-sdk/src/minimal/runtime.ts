import { createHash } from "node:crypto";
import type { ChatAgentRuntime, ChatHost, ChatTurn } from "../../../../core/src/chat/agent-runtime.js";
import type { Clarification, StateStore } from "../ports/state-store.js";
import { DEPLOY_QUESTION, type WalletAgent, type WalletResult } from "./agent.js";
import { classifyDeployAnswer, DEPLOY_NO, DEPLOY_YES } from "./deploy-answer.js";
import { errorFields, flowLog } from "../flow-log.js";

// Persist a runtime/context marker in existing plan_json. No synthetic plan steps or new tables.
function marker(host: ChatHost): string {
  const identity = [host.userId, host.walletAddress?.toLowerCase() ?? "", host.walletChainId ?? null, host.executionMode ?? 'wallet', host.autopaySessionRef ?? null];
  return `minimal-wallet-v1:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}

export function createMinimalRuntime(opts: {
  store: StateStore; agent: WalletAgent; historyLimit: number;
  clarify: { ttlMs: number; maxQuestions: number }; close?: () => Promise<void>;
}): ChatAgentRuntime {
  const { store } = opts;
  const active = new Set<string>();
  function finish(sessionId: string, runId: string, result: WalletResult, turnId?: string): ChatTurn {
    if (result.status === "waiting") throw new Error("Waiting results must be persisted with setWaiting");
    store.finishRun(runId, result.status, result.text, result.status === "failed" ? result.text : null);
    store.appendMessage(sessionId, "assistant", result.text, runId, turnId);
    return { runId, status: result.status, text: result.text, ...(result.title ? { title: result.title } : {}) };
  }
  const runtime: ChatAgentRuntime = {
    async handle(text, host, options) {
      const started = Date.now();
      flowLog("minimal-wallet", host, "turn.start");
      const sessionId = host.chatSessionId;
      if (active.has(sessionId)) return { runId: null, status: "failed", text: "A request is already running in this chat." };
      if (options.signal.aborted) return { runId: null, status: "cancelled", text: "Stopped." };
      active.add(sessionId);
      let runId: string | null = null;
      try {
        store.ensureSession(sessionId);
        if (text.trim().toLowerCase() === "/cancel") {
          return await runtime.cancelWaiting(host) ?? { runId: null, status: "cancelled", text: "There is no pending question." };
        }
        let waiting = store.getWaitingRun(sessionId);
        if (waiting && Date.now() - waiting.waitingSince > opts.clarify.ttlMs) {
          if (!store.claimWaitingRun(waiting.runId)) return { runId: waiting.runId, status: "failed", text: "That request is already being resumed." };
          store.finishRun(waiting.runId, "expired", null, "Clarification expired");
          options.onEvent({ type: "previous_question_expired" });
          waiting = null;
        }
        if (waiting && waiting.plan?.goal !== marker(host)) {
          if (!store.claimWaitingRun(waiting.runId)) return { runId: waiting.runId, status: "failed", text: "That request is already being resumed." };
          return finish(sessionId, waiting.runId, { status: "cancelled", text: "The agent runtime or connected wallet/chain or request execution mode changed. Please send the full request again." }, host.turnId);
        }
        // Load before append so the current input is not duplicated in model history.
        const history = store.loadRecentMessages(sessionId, opts.historyLimit);
        let request = text;
        let clarifications: Clarification[] = [];
        let questionsAsked = 0;
        if (waiting) {
          if (!store.claimWaitingRun(waiting.runId)) return { runId: waiting.runId, status: "waiting", text: "That question is already being answered." };
          runId = waiting.runId;
          request = waiting.userMessage;
          questionsAsked = waiting.questionsAsked;
          // The deploy question: any synonym of yes/no is recorded as the canonical answer, so the model and the intent
          // reviewer both see an unambiguous "yes, deploy" (or "no").
          const deployAnswer = waiting.question.includes(DEPLOY_QUESTION) ? classifyDeployAnswer(text) : null;
          const answer = deployAnswer === "yes" ? DEPLOY_YES : deployAnswer === "no" ? DEPLOY_NO : text;
          clarifications = [...waiting.clarifications, { kind: "planner_question", stepId: null, question: waiting.question, answer }];
          store.saveClarifications(runId, clarifications);
          options.onEvent({ type: "resumed" });
          flowLog("minimal-wallet", host, "run.resumed", { run: runId.slice(0, 8), clarifications: clarifications.length });
        } else {
          runId = store.createRun(sessionId, request, { firewallVerdict: host.firewall.verdict, firewallTraceId: host.firewall.traceId });
          store.savePlan(runId, { goal: marker(host), direct_answer: null, clarifying_question: null, reply_verdict: null, steps: [] });
          flowLog("minimal-wallet", host, "run.created", { run: runId.slice(0, 8), history: history.length });
        }
        store.appendMessage(sessionId, "user", text, runId, host.turnId);
        const result = await opts.agent.execute({ request, history, clarifications, host, options, taskId: runId });
        flowLog("minimal-wallet", host, "run.result", { run: runId.slice(0, 8), status: result.status });
        if (options.signal.aborted) return finish(sessionId, runId, { status: "cancelled", text: "Stopped. Check Activity before retrying any transaction." }, host.turnId);
        if (result.status !== "waiting") return finish(sessionId, runId, result, host.turnId);
        if (!result.deployQuestion && questionsAsked >= opts.clarify.maxQuestions) return finish(sessionId, runId, {
          // Asked the maximum number of questions and the last answer still was not enough: say so plainly.
          status: "failed", text: `I couldn't gather enough information to complete this request after ${opts.clarify.maxQuestions} questions, so nothing was built or sent. Please send a new request that includes everything at once (for a contract: who can do what, where funds go, amounts and any time limits; for a payment: recipient, asset, amount and chain).`,
        }, host.turnId);
        store.setWaiting(runId, {
          kind: "planner_question", stepId: null, question: result.text,
          // The deploy question is not a clarification: it does not use up one of the allowed questions.
          questionsAsked: questionsAsked + (result.deployQuestion ? 0 : 1), reaskCount: 0, clarifications,
        });
        store.appendMessage(sessionId, "assistant", result.text, runId, host.turnId);
        flowLog("minimal-wallet", host, "question.saved", { questions: questionsAsked + 1 });
        return { runId, status: "waiting", text: result.text };
      } catch (error) {
        flowLog("minimal-wallet", host, "run.error", errorFields(error));
        if (!runId) return { runId: null, status: "failed", text: "Could not start the agent request." };
        return finish(sessionId, runId, { status: "failed", text: "The request could not finish. Check Activity before retrying any transaction." }, host.turnId);
      } finally {
        active.delete(sessionId);
        flowLog("minimal-wallet", host, "turn.end", { ms: Date.now() - started });
      }
    },
    async cancelWaiting({ chatSessionId }) {
      const waiting = store.getWaitingRun(chatSessionId);
      if (!waiting || !store.claimWaitingRun(waiting.runId)) return null;
      return finish(chatSessionId, waiting.runId, { status: "cancelled", text: "Cancelled. Send a new request when ready." });
    },
    history: (sessionId, limit) => store.loadRecentMessages(sessionId, limit),
    async close() {
      try { await opts.close?.(); } finally { store.close(); }
    },
  };
  return runtime;
}
