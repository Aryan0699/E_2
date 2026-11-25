// orchestrator.ts
// load history → plan → execute steps in order → final answer, persisting as it goes.
// A run can pause to ask the user a question (status 'waiting'); the user's next
// message in that session resumes it. All pause state lives in the StateStore, so a
// pause survives restarts. Never imports SQLite, core DB helpers or MCP classes.

import type {
  Clarification,
  PendingKind,
  Plan,
  PlanStep,
  ReplyVerdict,
  StateStore,
  StepResult,
  WaitingRun,
} from "./ports/state-store.js";
import type { Planner } from "./agent/planner.js";
import type { Executor } from "./agent/executor.js";
import type { Answerer } from "./agent/answerer.js";

/** Options every agent call accepts: cancellation, and the trusted host (becomes the SDK run context). */
export interface AgentCallOptions {
  signal?: AbortSignal;
  host?: TurnHost;
  /** Called when a tool of THIS call started a transaction (simulation tool promoted the result). */
  onTicket?: (ticketId: string) => void;
}

/** Typed by the user to abandon a pending question. Handled in code, no LLM call. */
export const CANCEL_COMMAND = "/cancel";

/** Replies that don't answer: 1st → re-ask, 2nd → final warning, 3rd → auto-cancel. */
const MAX_REASKS = 3;

export type OrchestratorEvent =
  | { type: "planning" }
  | { type: "plan"; plan: Plan }
  | { type: "step_start"; step: PlanStep; index: number; total: number }
  | { type: "step_end"; step: PlanStep; result: StepResult; ms: number }
  | { type: "answering" }
  | { type: "waiting"; kind: PendingKind; question: string; questionsAsked: number }
  | { type: "resumed"; kind: PendingKind; stepId: string | null }
  | { type: "reask"; verdict: ReplyVerdict; count: number }
  | { type: "expired"; runId: string; waitedMs: number }
  | { type: "cancelled"; runId: string; reason: string }
  /** Core created a ticket: the user's app shows it and opens their wallet. */
  | { type: "ticket_ready"; ticketId: string };

export interface TurnResult {
  runId: string | null; // null only for "/cancel" with nothing to cancel
  status: "completed" | "failed" | "waiting" | "cancelled";
  answer: string;
  plan: Plan | null;
}

/** Trusted identity of the caller, from the host (never from the model). Also the SDK run context. */
export interface TurnHost {
  readonly expectedTransactionSteps?: number;
  readonly transactionMode?: 'simulate_only' | 'send';
  readonly userId: string;
  readonly chatSessionId: string;
  readonly turnId?: string;
  readonly firewall?: { readonly verdict: "ALLOW" | "SUSPICIOUS"; readonly traceId: string };
  /** The wallet the user signed in with; transaction tools act for this account. */
  readonly walletAddress?: string;
  /** The SIWE-verified chain; transaction tools act on this chain. */
  readonly walletChainId?: number;
  /** Allowed chains from policy with human-readable names. */
  readonly allowedChains?: readonly { readonly chainId: number; readonly name: string }[];
}

/** Per-call options. A server handling many users passes these on every call. */
export interface TurnOptions {
  /** Events of THIS call only. Falls back to the constructor's onEvent (the CLI's printer). */
  onEvent?: (e: OrchestratorEvent) => void;
  /** Aborting stops the turn at the next boundary and cancels in-flight LLM/tool calls. */
  signal?: AbortSignal;
  host?: TurnHost;
}

/** What one call carries through every phase, so concurrent turns never share state. */
interface Turn {
  emit(e: OrchestratorEvent): void;
  readonly signal: AbortSignal | undefined;
  readonly host: TurnHost | undefined;
}

export interface ClarifyOptions {
  /** A waiting run older than this is expired when the next message arrives. */
  ttlMs: number;
  /** Distinct questions one run may ask before it is cancelled. */
  maxQuestions: number;
}

/** What a run carries between phases (rebuilt from the store on resume). */
interface RunCtx {
  turn: Turn;
  runId: string;
  sessionId: string;
  request: string; // the run's original request, not the latest reply
  plan: Plan | null;
  results: Map<string, StepResult>;
  clarifications: Clarification[];
  questionsAsked: number;
}

/** Present when a phase is re-entered with the user's reply to a pending question. */
interface Resume {
  pending: { question: string; reply: string };
  wait: WaitingRun;
}

export class Orchestrator {
  constructor(
    private readonly deps: {
      store: StateStore;
      planner: Planner;
      executor: Executor;
      answerer: Answerer;
      historyLimit: number;
      clarify: ClarifyOptions;
      onEvent?: (e: OrchestratorEvent) => void;
      now?: () => number; // injectable clock (tests)
    }
  ) {}

  private makeTurn(opts: TurnOptions): Turn {
    const sink = opts.onEvent ?? this.deps.onEvent;
    return { emit: (e) => sink?.(e), signal: opts.signal, host: opts.host };
  }
  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Single entry point: a new request, a reply to a pending question, or /cancel. */
  async handle(sessionId: string, message: string, opts: TurnOptions = {}): Promise<TurnResult> {
    const { store } = this.deps;
    const turn = this.makeTurn(opts);
    const text = message.trim();
    store.ensureSession(sessionId);

    // 1. Stale questions are dropped, so an old wait can't swallow a new request.
    let waiting = store.getWaitingRun(sessionId);
    if (waiting) {
      const waitedMs = this.now() - waiting.waitingSince;
      if (waitedMs > this.deps.clarify.ttlMs && store.claimWaitingRun(waiting.runId)) {
        store.finishRun(waiting.runId, "expired", null, `no reply within ${Math.round(this.deps.clarify.ttlMs / 1000)}s`);
        turn.emit({ type: "expired", runId: waiting.runId, waitedMs });
        waiting = null;
      }
    }

    // 2. /cancel is handled in code.
    if (text.toLowerCase() === CANCEL_COMMAND) return this.cancelCommand(sessionId, text, waiting, turn);

    // 3. A waiting run means this message is the reply; otherwise it's a new request.
    return waiting ? this.resume(waiting, text, turn) : this.start(sessionId, text, turn);
  }

  // ---------------------------------------------------------------- entry paths

  private async start(sessionId: string, request: string, turn: Turn): Promise<TurnResult> {
    const { store, historyLimit } = this.deps;
    // History is loaded BEFORE the new message is written, so it isn't duplicated.
    const history = store.loadRecentMessages(sessionId, historyLimit);
    store.appendMessage(sessionId, "user", request);
    const fw = turn.host?.firewall;
    const runId = store.createRun(sessionId, request, fw ? { firewallVerdict: fw.verdict, firewallTraceId: fw.traceId } : undefined);
    const ctx: RunCtx = {
      turn,
      runId, sessionId, request, plan: null, results: new Map(), clarifications: [], questionsAsked: 0,
    };
    return this.planPhase(ctx, history, null);
  }

  private async resume(wait: WaitingRun, reply: string, turn: Turn): Promise<TurnResult> {
    const { store, historyLimit } = this.deps;
    // Atomic waiting → running: a second submit of the same reply loses here.
    if (!store.claimWaitingRun(wait.runId)) {
      return { runId: wait.runId, status: "waiting", answer: "That question is already being answered.", plan: wait.plan };
    }
    const history = store.loadRecentMessages(wait.sessionId, historyLimit);
    store.appendMessage(wait.sessionId, "user", reply, wait.runId);
    turn.emit({ type: "resumed", kind: wait.kind, stepId: wait.stepId });

    const ctx: RunCtx = {
      turn,
      runId: wait.runId,
      sessionId: wait.sessionId,
      request: wait.userMessage,
      plan: wait.plan,
      results: new Map(Object.entries(wait.completedSteps)),
      clarifications: wait.clarifications,
      questionsAsked: wait.questionsAsked,
    };
    // The original question, word for word, not however the model rephrased it.
    const resumeInfo: Resume = { pending: { question: wait.question, reply }, wait };

    if (wait.kind === "planner_question") return this.planPhase(ctx, history, resumeInfo);

    const index = ctx.plan?.steps.findIndex((s) => s.id === wait.stepId) ?? -1;
    if (index < 0) {
      return this.finish(ctx, "failed", "Sorry, I lost track of that request. Please send it again.", `resume: step ${wait.stepId} not in plan`);
    }
    return this.stepsPhase(ctx, index, resumeInfo);
  }

  private cancelCommand(sessionId: string, text: string, waiting: WaitingRun | null, turn: Turn): TurnResult {
    const { store } = this.deps;
    if (!waiting || !store.claimWaitingRun(waiting.runId)) {
      const answer = "There is nothing to cancel.";
      store.appendMessage(sessionId, "user", text);
      store.appendMessage(sessionId, "assistant", answer);
      return { runId: null, status: "completed", answer, plan: null };
    }
    store.appendMessage(sessionId, "user", text, waiting.runId);
    const answer = "OK, I've cancelled that request. Send a new message to start again.";
    turn.emit({ type: "cancelled", runId: waiting.runId, reason: "user" });
    store.finishRun(waiting.runId, "cancelled", answer, "cancelled by user");
    store.appendMessage(sessionId, "assistant", answer, waiting.runId);
    return { runId: waiting.runId, status: "cancelled", answer, plan: waiting.plan };
  }

  // ---------------------------------------------------------------- phases

  private async planPhase(ctx: RunCtx, history: Parameters<Planner["plan"]>[0]["history"], resume: Resume | null): Promise<TurnResult> {
    if (ctx.turn.signal?.aborted) return this.aborted(ctx);
    ctx.turn.emit({ type: "planning" });
    let plan: Plan;
    try {
      plan = await this.deps.planner.plan({
        request: ctx.request,
        history,
        clarifications: ctx.clarifications,
        pending: resume?.pending ?? null,
        ...this.callOpts(ctx),
      });console.log("[planner output]", { runId: ctx.runId, plan });
    } catch (e) {
      if (ctx.turn.signal?.aborted) return this.aborted(ctx);
      const msg = errMsg(e);
      // The user sees a plain message; the provider's error text stays in the run's error column and the logs.
      return this.finish(ctx, "failed", "Sorry, I couldn't work out how to answer that. Please try again, or rephrase it.", `planner: ${msg}`);
    }

    if (resume) {
      // The model judges the reply; the code decides what happens next.
      if (plan.reply_verdict === "unclear" || plan.reply_verdict === "unrelated") {
        return this.reask(ctx, resume.wait, plan.reply_verdict);
      }
      this.recordAnswer(ctx, "planner_question", null, resume.pending);
    }

    ctx.plan = plan;
    this.deps.store.savePlan(ctx.runId, plan);
    ctx.turn.emit({ type: "plan", plan });

    if (plan.clarifying_question) return this.askUser(ctx, "planner_question", null, plan.clarifying_question);
    if (plan.direct_answer !== null) return this.finish(ctx, "completed", plan.direct_answer, null);
    return this.stepsPhase(ctx, 0, null);
  }

  private async stepsPhase(ctx: RunCtx, from: number, resume: Resume | null): Promise<TurnResult> {
    const { store, executor } = this.deps;
    const plan = ctx.plan!;

    for (let i = from; i < plan.steps.length; i++) {
      if (ctx.turn.signal?.aborted) return this.aborted(ctx);
      const step = plan.steps[i]!;
      const resumingThisStep = resume !== null && i === from;
      ctx.turn.emit({ type: "step_start", step, index: i, total: plan.steps.length });

      // Each step sees only the results of its depends_on steps.
      const context = step.depends_on.length
        ? step.depends_on.map((d) => `[${d}] ${plan.steps.find((s) => s.id === d)?.task}\n→ ${ctx.results.get(d)?.output}`).join("\n\n")
        : null;

      const startedAt = Date.now();
      const r = await executor.execute({
        task: step.task,
        transactionStepCount: step.transaction_step_count ?? null,
        context,
        clarifications: ctx.clarifications,
        pending: resumingThisStep ? resume.pending : null,
        ...this.callOpts(ctx),
      }); console.log("[executor output]", { runId: ctx.runId, stepId: step.id, result: r });
      // LLM + MCP first...
      const finishedAt = Date.now();

      if (ctx.turn.signal?.aborted) {
        // Whatever the executor returned, the step was cut short.
        store.saveStepResult(ctx.runId, step.id, { status: "failed", output: null, error: "aborted" }, startedAt, finishedAt);
        return this.aborted(ctx);
      }

      if (resumingThisStep) {
        if (r.reply_verdict === "unclear" || r.reply_verdict === "unrelated") {
          return this.reask(ctx, resume.wait, r.reply_verdict);
        }
        this.recordAnswer(ctx, "executor_question", step.id, resume.pending);
      }

      // The step stays 'pending' in the DB while the run waits; it re-runs on resume.
      if (r.status === "needs_input") return this.askUser(ctx, "executor_question", step.id, r.question!);

      const result: StepResult = { status: r.status, output: r.output, error: r.error };
      store.saveStepResult(ctx.runId, step.id, result, startedAt, finishedAt); // ...then write, per step
      ctx.results.set(step.id, result);
      ctx.turn.emit({ type: "step_end", step, result, ms: finishedAt - startedAt });

      if (result.status !== "success") {
        // Stop on the first failure.
        const answer = `I couldn't complete step ${step.id} ("${step.task}"): ${result.error ?? "unknown error"}`;
        return this.finish(ctx, "failed", answer, `step ${step.id}: ${result.error}`);
      }
    }

    if (ctx.turn.signal?.aborted) return this.aborted(ctx);
    ctx.turn.emit({ type: "answering" });
    const summary = plan.steps.map((s) => `[${s.id}] ${s.task}\n→ ${ctx.results.get(s.id)?.output}`).join("\n\n");
    try {
      const answer = await this.deps.answerer.answer(ctx.request, summary, ctx.clarifications, this.callOpts(ctx));
      return this.finish(ctx, "completed", answer || summary, null);
    } catch (e) {
      if (ctx.turn.signal?.aborted) return this.aborted(ctx);
      // Steps succeeded; fall back to the raw results rather than losing them.
      return this.finish(ctx, "completed", summary, `answerer: ${errMsg(e)}`);
    }
  }

  /** signal + trusted host for one agent call; only keys that are set (exactOptionalPropertyTypes-safe). */
  private callOpts(ctx: RunCtx): AgentCallOptions {
    return {
      ...(ctx.turn.signal ? { signal: ctx.turn.signal } : {}),
      ...(ctx.turn.host ? { host: ctx.turn.host } : {}),
      onTicket: (ticketId) => ctx.turn.emit({ type: "ticket_ready", ticketId }),
    };
  }

  /** The turn was stopped (user, timeout or shutdown). */
  private aborted(ctx: RunCtx): TurnResult {
    ctx.turn.emit({ type: "cancelled", runId: ctx.runId, reason: "aborted" });
    return this.finish(ctx, "cancelled", "Stopped.", "aborted");
  }

  // ---------------------------------------------------------------- pausing

  /** Pause the run on a NEW question (re-asks of the same question go through reask). */
  private askUser(ctx: RunCtx, kind: PendingKind, stepId: string | null, question: string): TurnResult {
    console.log("[clarification asked]", { runId: ctx.runId, kind, stepId, question });
    const questionsAsked = ctx.questionsAsked + 1;
    if (questionsAsked > this.deps.clarify.maxQuestions) {
      ctx.turn.emit({ type: "cancelled", runId: ctx.runId, reason: "too many questions" });
      return this.finish(
        ctx,
        "cancelled",
        "I'd need more details than I can ask for in one request, so I've stopped here. " +
          "Please send the request again with all the details included.",
        `question cap (${this.deps.clarify.maxQuestions}) reached`
      );
    }
    this.deps.store.setWaiting(ctx.runId, {
      kind, stepId, question, questionsAsked, reaskCount: 0, clarifications: ctx.clarifications,
    });
    this.deps.store.appendMessage(ctx.sessionId, "assistant", question, ctx.runId);
    ctx.turn.emit({ type: "waiting", kind, question, questionsAsked });
    return { runId: ctx.runId, status: "waiting", answer: question, plan: ctx.plan };
  }

  /** The reply didn't answer. Messages are written in code so they can't be skipped or reworded. */
  private reask(ctx: RunCtx, wait: WaitingRun, verdict: ReplyVerdict): TurnResult {
    const count = wait.reaskCount + 1;
    ctx.turn.emit({ type: "reask", verdict, count });

    if (count >= MAX_REASKS) {
      ctx.turn.emit({ type: "cancelled", runId: ctx.runId, reason: "no usable answer" });
      return this.finish(
        ctx,
        "cancelled",
        "I couldn't get the information I needed, so I've cancelled this request. Send a new message to start again.",
        `re-ask cap (${MAX_REASKS}) reached`
      );
    }

    const lead = verdict === "unrelated" ? "That doesn't look like an answer to my question." : "That didn't answer my question.";
    const text =
      count === 1
        ? `${lead} ${wait.question}`
        : `I still don't have what I need to continue. Please answer: ${wait.question}\n` +
          `Or type ${CANCEL_COMMAND} to stop and start something new.`;

    this.deps.store.setWaiting(ctx.runId, {
      kind: wait.kind,
      stepId: wait.stepId,
      question: wait.question, // always the original question
      questionsAsked: wait.questionsAsked,
      reaskCount: count,
      clarifications: ctx.clarifications,
    });
    this.deps.store.appendMessage(ctx.sessionId, "assistant", text, ctx.runId);
    return { runId: ctx.runId, status: "waiting", answer: text, plan: ctx.plan };
  }

  private recordAnswer(ctx: RunCtx, kind: PendingKind, stepId: string | null, p: Resume["pending"]): void {
    ctx.clarifications = [...ctx.clarifications, { kind, stepId, question: p.question, answer: p.reply }];
    this.deps.store.saveClarifications(ctx.runId, ctx.clarifications);
  }

  private finish(
    ctx: RunCtx,
    status: "completed" | "failed" | "cancelled",
    answer: string,
    error: string | null
  ): TurnResult {
    this.deps.store.finishRun(ctx.runId, status, answer, error);
    this.deps.store.appendMessage(ctx.sessionId, "assistant", answer, ctx.runId);
    return { runId: ctx.runId, status, answer, plan: ctx.plan };
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
