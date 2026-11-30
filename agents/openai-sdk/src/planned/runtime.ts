import { randomUUID } from 'node:crypto';
import type { ChatAgentRuntime, ChatHost, ChatScope, ChatTurn, ChatTurnOptions, WorkflowUpdate, ChatAgentRuntimeDeps } from '../../../../core/src/chat/agent-runtime.js';
import { isTerminal } from '../../../../core/src/domain/execution-ticket.js';
import type { StateStore } from '../ports/state-store.js';
import type { WalletAgent, WalletInput } from '../minimal/agent.js';
import { validatePlan, type WorkflowPlan } from './planner.js';
import type { Stage, WorkflowState, WorkflowStore } from './store.js';
import type { ReferenceOrigin } from '../../../../core/src/transactions/intent-review.js';

const unfinished = (state: WorkflowState) => ['running', 'awaiting_user', 'awaiting_execution'].includes(state.status);
const sameHost = (a: ChatHost, b: ChatHost) => a.userId === b.userId && a.walletAddress?.toLowerCase() === b.walletAddress?.toLowerCase()
  && a.walletChainId === b.walletChainId && (a.executionMode ?? 'wallet') === (b.executionMode ?? 'wallet') && a.autopaySessionRef === b.autopaySessionRef;
const stagesFor = (plan: WorkflowPlan, root: string): Stage[] => (plan.mode === 'prepare'
  ? [{ id: 'preview', task: `Prepare the complete buildable sequence in one simulation and review, without sending:\n${plan.subtasks.map((s) => `${s.id}: ${s.task}`).join('\n')}`, dependsOn: [], completionCriteria: 'Reviewed combined dry-run preview; no execution ticket.' }]
  : plan.subtasks).map((s) => ({ ...s, taskId: `${root}:${s.id}`, status: 'pending', summary: '' }));

export function createPlannedRuntime(opts: {
  store: StateStore; workflows: WorkflowStore; agent: WalletAgent; planner(input: WalletInput): Promise<WorkflowPlan>;
  execution: NonNullable<ChatAgentRuntimeDeps['execution']>;
  historyLimit: number; maxSteps: number; tokenBudget?: number; clarify: { ttlMs: number; maxQuestions: number }; runTimeoutMs: number;
  origins(host: ChatHost, value: unknown): ReferenceOrigin[];
  published(taskId: string): string | undefined;
  close?: () => Promise<void>;
}): ChatAgentRuntime {
  const active = new Map<string, Promise<ChatTurn>>();
  const sessions = new Set<string>();
  const controllers = new Map<string, AbortController>();
  const listeners = new Map<string, Set<(update: WorkflowUpdate) => void>>();
  const watched = new Map<string, () => void>();
  let closed = false;
  const snapshot = (s: WorkflowState): WorkflowUpdate => ({ workflowId: s.id, activeSubtaskId: s.stages[s.index]?.id, questionVersion: s.questionsAsked, status: s.status, updatedAt: s.updatedAt,
    executionMode: s.host.executionMode ?? 'wallet',
    subtasks: s.stages.map(({ id, task, status }) => ({ id, task, status })),
    ticketIds: s.stages.flatMap((s) => s.ticketId ? [s.ticketId] : []),
    simulationIds: s.stages.flatMap((s) => s.simulationId ? [s.simulationId] : []),
  });
  const notify = (s: WorkflowState) => {
    opts.workflows.save(s);
    for (const cb of listeners.get(s.host.chatSessionId) ?? []) { try { cb(snapshot(s)); } catch { /* a closed view cannot stop the workflow */ } }
  };
  function note(s: WorkflowState, text: string) {
    opts.store.appendMessage(s.host.chatSessionId, 'assistant', text, s.id, s.host.turnId);
  }
  function watch(s: WorkflowState) {
    const id = s.stages[s.index]?.ticketId;
    if (!id || watched.has(id)) return;
    watched.set(id, opts.execution.events.subscribe(id, () => { void dispatch(s.id).catch(() => undefined); }));
  }
  function finish(s: WorkflowState, responses: string[]): ChatTurn {
    const status = s.stages.every((s) => s.status === 'completed') ? 'completed' : 'partial';
    s.status = status;
    const text = status === 'completed' ? 'Request completed.'
      : s.stages.some((s) => s.status === 'completed' || s.status === 'partial')
        ? 'Request partially completed. Check Activity for details.'
        : 'Request could not be completed. Check Activity for details.';
    opts.store.finishRun(s.id, 'completed', text, null);
    note(s, text); notify(s);
    return { runId: s.id, status: 'completed', text: [...responses, text].join('\n\n') };
  }
  async function cancel(s: WorkflowState): Promise<ChatTurn> {
    controllers.get(s.id)?.abort();
    s.status = 'cancelled';
    notify(s); // revoke future wallet authorization before touching an existing claim
    for (const stage of s.stages) if (stage.ticketId) {
      // reject only closes unsent items; submitted transactions remain under receipt verification.
      opts.execution.service.reject(stage.ticketId, { reasonCode: 'workflow_cancelled' }, { userId: s.host.userId, sessionId: s.host.chatSessionId, walletId: s.host.walletAddress ?? '', source: 'USER' });
      watched.get(stage.ticketId)?.(); watched.delete(stage.ticketId);
    }
    const text = 'Workflow cancelled. Future subtasks and new wallet requests are stopped. An already-open wallet request may still be signed; submitted transactions remain visible in Activity.';
    opts.store.finishRun(s.id, 'cancelled', text, null); note(s, text); notify(s);
    return { runId: s.id, status: 'cancelled', text };
  }
  async function advance(id: string, turnOptions?: ChatTurnOptions, budget = { remaining: opts.tokenBudget ?? 100_000 }): Promise<ChatTurn> {
    let s = opts.workflows.load(id)!;
    if (!s || !unfinished(s)) return { runId: id, status: 'completed', text: 'This workflow has finished.' };
    if (!opts.workflows.claim(id)) return { runId: id, status: 'completed', text: 'This workflow is already progressing.' };
    const controller = new AbortController();
    controllers.set(id, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(opts.runTimeoutMs), ...(turnOptions ? [turnOptions.signal] : [])]);
    const responses: string[] = [];
    try {
      while (!closed && s.index < s.stages.length && unfinished(s)) {
        const stage = s.stages[s.index]!;
        if (stage.status === 'awaiting_user') return { runId: id, status: 'waiting', text: s.question! };
        if (stage.status === 'awaiting_execution') {
          const view = opts.execution.service.getTicket(stage.ticketId!, { userId: s.host.userId, sessionId: s.host.chatSessionId, walletId: s.host.walletAddress ?? '', source: 'USER' });
          if (!view.ok) throw new Error('Workflow ticket is unavailable; no stage was replayed.');
          if (!isTerminal(view.ticket.status) || view.steps.some((step) => ['submitted', 'claiming', 'signing'].includes(step.status))) {
            watch(s);
            return { runId: id, status: 'completed', text: responses.length ? responses.join('\n\n') : stage.summary || 'Waiting for wallet execution. Follow Activity for progress.' };
          }
          stage.transactions = view.steps.map(({ stepIndex, status, reasonCode }) => ({ stepIndex, status, reasonCode }));
          const excluded = (view.ticket.plan?.keptSteps.length ?? view.ticket.stepCount) < (view.ticket.plan?.originalStepCount ?? view.ticket.stepCount);
          stage.status = view.ticket.status === 'succeeded' ? excluded ? 'partial' : 'completed'
            : view.ticket.status === 'partially_succeeded' ? 'partial' : 'failed';
          stage.summary = `Verified execution: ${view.ticket.status}; ${view.ticket.executedSteps}/${view.ticket.stepCount} confirmed${excluded ? '; some original transactions were excluded' : ''}.`;
          watched.get(stage.ticketId!)?.(); watched.delete(stage.ticketId!);
          delete stage.conversation;
          s.index++; s.status = 'running'; notify(s);
          continue;
        }
        if (signal.aborted) throw new Error('Workflow stopped or timed out.');
        if (budget.remaining <= 0) throw new Error('The model token budget was exhausted; no further subtask was started.');
        stage.status = 'working'; s.status = 'running'; notify(s);
        const input: WalletInput = {
          request: s.originalRequest, tokenAllowance: budget.remaining, onTokensUsed: (tokens) => { budget.remaining -= tokens; },
          history: s.index === 0 && !stage.conversation ? s.initialHistory : [],
          clarifications: s.clarifications,
          conversation: stage.conversation,
          taskId: stage.taskId, host: s.host,
          workflow: { rootId: s.id, organizedRequest: s.plan.organizedRequest, constraints: s.plan.constraints,
            activeSubtask: { id: stage.id, task: stage.task, dependsOn: stage.dependsOn },
            completed: s.stages.slice(0, s.index).map(({ id, task, status, summary, transactions }) => ({ id, task, status, summary, transactions })),
            remaining: s.stages.slice(s.index + 1).map(({ id, task }) => ({ id, task })),
            referenceOrigins: opts.origins(s.host, { request: s.originalRequest, clarifications: s.clarifications, stages: s.stages.map(({ task, summary }) => ({ task, summary })) }),
            prepareOnly: s.plan.mode !== 'send',
          },
          options: { signal, onEvent: (event) => {
            if (event.type === 'ticket_ready') { stage.ticketId = event.ticketId; stage.status = 'awaiting_execution'; s.status = 'awaiting_execution'; watch(s); }
            if (event.type === 'simulation_ready') stage.simulationId = event.simulationId;
            if (event.type === 'ticket_ready' || event.type === 'simulation_ready') notify(s);
            if (event.type !== 'planning' && event.type !== 'planned') turnOptions?.onEvent(event.type === 'step' ? { ...event, index: s.index, total: s.stages.length } : event);
          } },
        };
        const result = await opts.agent.execute(input);
        // A concurrent /cancel wins over any late model result.
        if (opts.workflows.load(id)?.status === 'cancelled') return { runId: id, status: 'cancelled', text: 'Workflow cancelled.' };
        responses.push(result.text);
        stage.ticketId ??= opts.published(stage.taskId);
        if (result.pendingTasks) {
          if (s.revisions >= 3 || s.plan.mode !== 'send') throw new Error('Pending-plan revision limit reached or preview is already combined.');
          const pendingIds = new Set(s.stages.slice(s.index + 1).map((item) => item.id));
          if (result.pendingTasks.length !== pendingIds.size || result.pendingTasks.some((item) => !pendingIds.has(item.id))) throw new Error('A revision must retain every pending objective and its stable ID.');
          const prefix = s.stages.slice(0, s.index + 1);
          const revised = validatePlan({ ...s.plan, subtasks: [...prefix.map(({ id, task, dependsOn, completionCriteria }) => ({ id, task, dependsOn, completionCriteria })), ...result.pendingTasks] }, opts.maxSteps);
          s.stages = [...prefix, ...stagesFor(revised, s.id).slice(prefix.length)]; s.plan = revised; s.revisions++;
        }
        if (stage.ticketId) {
          stage.status = 'awaiting_execution'; stage.summary = result.text; s.status = 'awaiting_execution';
          note(s, result.text); notify(s); watch(s);
          // Reconcile again after execute: settlement may have raced the model's final response.
          continue;
        }
        if (result.status === 'cancelled' || signal.aborted) throw new Error('Active subtask stopped. No published work was replayed.');
        if (result.status === 'waiting') {
          if (s.questionsAsked >= opts.clarify.maxQuestions) throw new Error('Clarification limit reached; send a new request with the missing details.');
          stage.status = 'awaiting_user'; stage.conversation = result.conversation;
          s.status = 'awaiting_user'; s.question = result.text; s.questionsAsked++; s.waitingSince = Date.now();
          opts.store.setWaiting(s.id, { kind: 'executor_question', stepId: stage.id, question: result.text,
            questionsAsked: s.questionsAsked, reaskCount: 0, clarifications: s.clarifications });
          note(s, result.text); notify(s);
          return { runId: id, status: 'waiting', text: responses.join('\n\n') };
        }
        stage.status = result.workflowOutcome === 'blocked' ? 'blocked' : result.status === 'failed' ? 'failed' : 'completed';
        // Reported reasoning stays labelled; only transaction statuses above are backend-verified.
        stage.summary = `Builder report: ${result.text}`;
        delete stage.conversation;
        note(s, result.text);
        s.index++; notify(s);
      }
      return finish(s, responses);
    } catch (error) {
      s = opts.workflows.load(id) ?? s;
      if (s.status === 'cancelled') return { runId: id, status: 'cancelled', text: 'Workflow cancelled.' };
      const stage = s.stages[s.index];
      // A published ticket is never reconstructed automatically, even on timeout.
      if (stage) stage.ticketId ??= opts.published(stage.taskId);
      if (stage?.ticketId) { stage.status = 'awaiting_execution'; s.status = 'awaiting_execution'; watch(s); }
      else { s.status = 'failed'; if (stage) stage.status = 'failed'; opts.store.finishRun(id, 'failed', null, 'workflow_interrupted'); }
      const text = stage?.ticketId ? 'Execution was published. Follow Activity; the workflow will reconcile it before continuing.'
        : error instanceof Error ? error.message : 'Workflow could not continue.';
      note(s, text); notify(s);
      return { runId: id, status: stage?.ticketId ? 'completed' : 'failed', text };
    } finally { opts.workflows.release(id); controllers.delete(id); }
  }
  function dispatch(id: string, options?: ChatTurnOptions, budget?: { remaining: number }): Promise<ChatTurn> {
    if (closed) return Promise.resolve({ runId: id, status: 'cancelled', text: 'Server stopping.' });
    const existing = active.get(id);
    if (existing) return existing;
    const promise = advance(id, options, budget).finally(() => { active.delete(id); });
    active.set(id, promise);
    return promise;
  }
  opts.workflows.resetLeases();
  // Reconcile stored tickets on startup; never reconstruct a model call interrupted before publication.
  for (const s of opts.workflows.unfinished()) {
    const stage = s.stages[s.index];
    if (stage?.status === 'working') {
      stage.ticketId ??= opts.published(stage.taskId);
      if (stage.ticketId) { stage.status = 'awaiting_execution'; s.status = 'awaiting_execution'; }
      else { stage.status = 'failed'; s.status = 'failed'; opts.store.finishRun(s.id, 'failed', null, 'interrupted_before_publication'); }
      notify(s);
    }
    if (s.status === 'awaiting_execution') { watch(s); void dispatch(s.id); }
    else if (s.status === 'running') void dispatch(s.id);
  }
  // Ticket TTLs have no chain event. Reconcile only workflows awaiting a ticket, not every completed ticket.
  const timer = setInterval(() => { for (const s of opts.workflows.unfinished()) if (s.status === 'awaiting_execution') void dispatch(s.id); }, 1000);
  timer.unref();
  return {
    async handle(text, host, options) {
      if (text.trim().toLowerCase() === '/cancel') return await this.cancelWaiting(host) ?? { runId: null, status: 'cancelled', text: 'There is no active workflow.' };
      if (sessions.has(host.chatSessionId)) return { runId: null, status: 'failed', text: 'A workflow is already processing this chat.' };
      sessions.add(host.chatSessionId);
      let created: string | undefined;
      try {
        const previous = opts.workflows.latest(host.chatSessionId, host.userId);
        if (previous && unfinished(previous)) {
          if (!sameHost(previous.host, host)) { await cancel(previous); return { runId: previous.id, status: 'cancelled', text: 'Wallet, chain or execution mode changed. The workflow was stopped; send the full request again.' }; }
          if (previous.status !== 'awaiting_user') return { runId: previous.id, status: 'completed', text: 'Your workflow is still in progress. Follow Activity or send /cancel before starting another request.' };
          if (host.workflowReply && (host.workflowReply.workflowId !== previous.id || host.workflowReply.subtaskId !== previous.stages[previous.index]?.id || host.workflowReply.questionVersion !== previous.questionsAsked)) return { runId: previous.id, status: 'waiting', text: 'That answer targets an older question. Refresh the conversation and answer the current question.' };
          if (Date.now() - (previous.waitingSince ?? 0) > opts.clarify.ttlMs) { await cancel(previous); return { runId: previous.id, status: 'cancelled', text: 'The question expired. Earlier completed work is retained in Activity; send a new request for the remaining work.' }; }
          if (!opts.store.claimWaitingRun(previous.id)) return { runId: previous.id, status: 'failed', text: 'That question is already being answered.' };
          previous.clarifications.push({ kind: 'executor_question', stepId: previous.stages[previous.index]!.id, question: previous.question!, answer: text });
          opts.store.saveClarifications(previous.id, previous.clarifications);
          opts.store.appendMessage(host.chatSessionId, 'user', text, previous.id, host.turnId);
          previous.host = { ...previous.host, turnId: host.turnId };
          previous.status = 'running'; previous.stages[previous.index]!.status = 'pending'; delete previous.question;
          notify(previous);
          return await dispatch(previous.id, options);
        }
        const history = opts.store.loadRecentMessages(host.chatSessionId, opts.historyLimit);
        opts.store.ensureSession(host.chatSessionId);
        const id = opts.store.createRun(host.chatSessionId, text, { firewallVerdict: host.firewall.verdict, firewallTraceId: host.firewall.traceId });
        created = id;
        opts.store.appendMessage(host.chatSessionId, 'user', text, id, host.turnId);
        options.onEvent({ type: 'planning' });
        const budget = { remaining: opts.tokenBudget ?? 100_000 };
        const plan = await opts.planner({ request: text, history, clarifications: [], host, options, taskId: id, tokenAllowance: budget.remaining, onTokensUsed: (tokens) => { budget.remaining -= tokens; } });
        if (options.signal.aborted) throw new Error('Planning stopped.');
        const s: WorkflowState = { version: 1, id, host, originalRequest: text, plan, stages: stagesFor(plan, id), index: 0,
          status: 'running', clarifications: [], initialHistory: history, questionsAsked: 0, revisions: 0, updatedAt: Date.now() };
        opts.store.savePlan(id, { goal: plan.organizedRequest, direct_answer: null, clarifying_question: null, reply_verdict: null, steps: [] });
        notify(s); options.onEvent({ type: 'planned', steps: s.stages.length });
        return await dispatch(id, options, budget);
      } catch {
        if (created) opts.store.finishRun(created, 'failed', null, 'planning_failed');
        return { runId: created ?? null, status: 'failed', text: 'Could not create a valid plan. Nothing was sent.' };
      } finally { sessions.delete(host.chatSessionId); }
    },
    async cancelWaiting(scope) {
      const s = opts.workflows.latest(scope.chatSessionId, scope.userId);
      return s && unfinished(s) ? cancel(s) : null;
    },
    history: (sessionId, limit) => opts.store.loadRecentMessages(sessionId, limit),
    workflow(scope) { const s = opts.workflows.latest(scope.chatSessionId, scope.userId); return s ? snapshot(s) : null; },
    subscribeWorkflow(scope: ChatScope, cb) {
      const set = listeners.get(scope.chatSessionId) ?? new Set();
      const guarded = (update: WorkflowUpdate) => { if (opts.workflows.latest(scope.chatSessionId, scope.userId)?.id === update.workflowId) cb(update); };
      set.add(guarded); listeners.set(scope.chatSessionId, set);
      return () => { set.delete(guarded); if (!set.size) listeners.delete(scope.chatSessionId); };
    },
    async close() {
      closed = true; clearInterval(timer);
      for (const stop of watched.values()) stop();
      for (const c of controllers.values()) c.abort();
      await Promise.allSettled(active.values());
      await opts.close?.(); opts.store.close();
    },
  };
}
