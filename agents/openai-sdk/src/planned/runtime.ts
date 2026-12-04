import type { ChatAgentRuntime, ChatEvent, ChatHost, ChatScope, ChatTurn, ChatTurnOptions, WorkflowUpdate, ChatAgentRuntimeDeps, TurnScope } from '../../../../core/src/chat/agent-runtime.js';
import { isTerminal } from '../../../../core/src/domain/execution-ticket.js';
import type { StateStore } from '../ports/state-store.js';
import type { WalletAgent, WalletInput } from '../minimal/agent.js';
import { planCheckFor, splitRequest, validatePlan, type Subtask, type WorkflowPlan } from './planner.js';
import type { Stage, WorkflowState, WorkflowStore } from './store.js';
import type { ReferenceOrigin, VerifiedProceedRef } from '../../../../core/src/transactions/intent-review.js';
import { flowLog } from '../flow-log.js';
import { explicitlyRequestsSend } from '../shared/send-intent.js';

const unfinished = (state: WorkflowState) => ['running', 'awaiting_user', 'awaiting_execution'].includes(state.status);
const sameHost = (a: ChatHost, b: ChatHost) => a.userId === b.userId && a.walletAddress?.toLowerCase() === b.walletAddress?.toLowerCase()
  && a.walletChainId === b.walletChainId && (a.executionMode ?? 'wallet') === (b.executionMode ?? 'wallet') && a.autopaySessionRef === b.autopaySessionRef;

/**
 * Execution stages from logical subtasks. Consecutive subtasks with no dependency on each other share one stage
 * (one simulation, one review, one wallet ticket); a new stage starts only where a subtask needs the confirmed
 * result of an earlier one. All members of an atomic group are pulled into the stage of the first member.
 * Prepare mode is always one combined dry-run stage.
 */
export function groupStages(subtasks: readonly Subtask[], root: string, mode: WorkflowPlan['mode'], atomicGroups: readonly (readonly string[])[] = []): Stage[] {
  if (!subtasks.length) return [];
  if (mode === 'prepare') {
    return [{ id: 'preview', subtaskIds: subtasks.map((s) => s.id), task: `Prepare the complete buildable sequence in one simulation and review, without sending:\n${subtasks.map((s) => `${s.id}: ${s.task}`).join('\n')}`,
      dependsOn: [], completionCriteria: 'Reviewed combined dry-run preview; no execution ticket.', taskId: `${root}:preview`, status: 'pending', summary: '' }];
  }
  // Level scheduling: a subtask runs in the first stage after every stage it depends on; dependencies outside
  // this list (already completed stages, during a revision) count as satisfied. Atomic groups share the
  // highest level of their members. Plan order is kept inside each stage.
  const level = new Map<string, number>();
  const ids = new Set(subtasks.map((s) => s.id));
  for (const subtask of subtasks) {
    level.set(subtask.id, Math.max(-1, ...subtask.dependsOn.filter((dep) => ids.has(dep)).map((dep) => level.get(dep) ?? -1)) + 1);
  }
  for (const group of atomicGroups) {
    const top = Math.max(...group.filter((id) => level.has(id)).map((id) => level.get(id)!));
    for (const id of group) if (level.has(id)) level.set(id, top);
    // Raising a member can push its dependants later; re-derive their levels in plan order.
    for (const subtask of subtasks) {
      const min = Math.max(-1, ...subtask.dependsOn.filter((dep) => ids.has(dep)).map((dep) => level.get(dep)!)) + 1;
      if (level.get(subtask.id)! < min) level.set(subtask.id, min);
    }
  }
  const groups: Subtask[][] = [];
  for (const subtask of subtasks) (groups[level.get(subtask.id)!] ??= []).push(subtask);
  return groups.filter(Boolean).map((group) => {
    const ids = new Set(group.map((s) => s.id));
    const id = group.length === 1 ? group[0]!.id : group.map((s) => s.id).join('+').slice(0, 64);
    return {
      id, subtaskIds: group.map((s) => s.id),
      task: group.length === 1 ? group[0]!.task : `Complete these independent objectives together in one batch:\n${group.map((s) => `${s.id}: ${s.task}`).join('\n')}`,
      dependsOn: [...new Set(group.flatMap((s) => s.dependsOn).filter((dep) => !ids.has(dep)))],
      completionCriteria: group.map((s) => s.completionCriteria).join(' '),
      taskId: `${root}:${id}`, status: 'pending', summary: '',
    } satisfies Stage;
  });
}

/** Human-readable final message: what each objective achieved, from host-verified status where available. */
function finalMessage(s: WorkflowState): string {
  const label = (status: Stage['status']) => ({ completed: 'done', partial: 'partly done', blocked: 'blocked', failed: 'not completed' } as Record<string, string>)[status] ?? status;
  const taskOf = new Map(s.plan.subtasks.map((t) => [t.id, t.task]));
  const objective = (stage: Stage) => (stage.subtaskIds ?? [stage.id]).map((id) => (taskOf.get(id) ?? id).replace(/\.$/, '')).join('; ').slice(0, 160);
  const lines = s.stages.map((stage) => `- ${objective(stage)}: ${label(stage.status)}${stage.status === 'blocked' || stage.status === 'failed' ? ` (${(stage.summary.replace(/^Builder report:\s*/, '') || 'see Activity').slice(0, 200)})` : ''}`);
  const all = s.stages.every((stage) => stage.status === 'completed');
  const any = s.stages.some((stage) => stage.status === 'completed' || stage.status === 'partial');
  const head = all ? 'Request completed.' : any ? 'Request partially completed. Check Activity for details.' : 'Request could not be completed. Check Activity for details.';
  return s.stages.length > 1 ? `${head}\n${lines.join('\n')}` : head;
}

export function createPlannedRuntime(opts: {
  store: StateStore; workflows: WorkflowStore; agent: WalletAgent; planner(input: WalletInput): Promise<WorkflowPlan>;
  execution: NonNullable<ChatAgentRuntimeDeps['execution']>;
  historyLimit: number; maxSteps: number;
  /** Per-stage builder budget (tokens); the workflow total is capped separately. */
  tokenBudget?: number; workflowTokenBudget?: number; plannerTokenBudget?: number;
  clarify: { ttlMs: number; maxQuestions: number }; runTimeoutMs: number;
  origins(host: ChatHost, value: unknown): ReferenceOrigin[];
  published(taskId: string): string | undefined;
  /** Host-verified token amounts received in a settled stage's confirmed transactions, saved as placeholders. */
  proceeds?(host: ChatHost, stage: Stage, txHashes: readonly string[]): Promise<VerifiedProceedRef[]>;
  /** Persistent event sink for work that continues after the turn returned (core's ChatAgentRuntimeDeps.events). */
  events?(scope: TurnScope): (event: ChatEvent) => void;
  close?: () => Promise<void>;
}): ChatAgentRuntime {
  const active = new Map<string, Promise<ChatTurn>>();
  const sessions = new Set<string>();
  const controllers = new Map<string, AbortController>();
  const listeners = new Map<string, Set<(update: WorkflowUpdate) => void>>();
  const watched = new Map<string, () => void>();
  const stageBudget = opts.tokenBudget ?? 100_000;
  const workflowBudget = opts.workflowTokenBudget ?? stageBudget * 4;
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
  /** Live turn events when a turn is attached; otherwise the persistent sink (background stages). */
  const sinkFor = (s: WorkflowState, turnOptions?: ChatTurnOptions): (event: ChatEvent) => void =>
    turnOptions?.onEvent ?? opts.events?.({ userId: s.host.userId, chatSessionId: s.host.chatSessionId, turnId: s.host.turnId }) ?? (() => {});
  function note(s: WorkflowState, text: string) {
    opts.store.appendMessage(s.host.chatSessionId, 'assistant', text, s.id, s.host.turnId);
  }
  function watch(s: WorkflowState) {
    const id = s.stages[s.index]?.ticketId;
    if (!id || watched.has(id)) return;
    watched.set(id, opts.execution.events.subscribe(id, () => { void dispatch(s.id).catch(() => undefined); }));
  }
  function finish(s: WorkflowState, responses: string[], emit: (event: ChatEvent) => void): ChatTurn {
    const status = s.stages.every((s) => s.status === 'completed') ? 'completed' : 'partial';
    s.status = status;
    const text = finalMessage(s);
    opts.store.finishRun(s.id, 'completed', text, null);
    note(s, text); notify(s);
    emit({ type: 'decision', component: 'workflow', decision: `workflow_${status}`, detail: JSON.stringify(s.stages.map(({ id, status }) => ({ id, status }))) });
    flowLog('planned-wallet', s.host, 'workflow.end', { status, stages: s.stages.length });
    return { runId: s.id, status: 'completed', text: [...responses, text].join('\n\n'), ...(s.title ? { title: s.title } : {}) };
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
  async function advance(id: string, turnOptions?: ChatTurnOptions): Promise<ChatTurn> {
    let s = opts.workflows.load(id)!;
    if (!s || !unfinished(s)) return { runId: id, status: 'completed', text: 'This workflow has finished.' };
    if (!opts.workflows.claim(id)) return { runId: id, status: 'completed', text: 'This workflow is already progressing.' };
    const controller = new AbortController();
    controllers.set(id, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(opts.runTimeoutMs), ...(turnOptions ? [turnOptions.signal] : [])]);
    const emit = sinkFor(s, turnOptions);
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
          // Actual proceeds for dependent stages: read from confirmed receipts by the host, never from model text or quotes.
          const confirmed = view.steps.flatMap((step) => step.status === 'confirmed' && step.txHash ? [step.txHash] : []);
          if (opts.proceeds && confirmed.length && s.stages.slice(s.index + 1).some((later) => later.dependsOn.some((dep) => stage.subtaskIds?.includes(dep) || dep === stage.id))) {
            try { stage.verifiedProceeds = await opts.proceeds(s.host, stage, confirmed); }
            catch { stage.verifiedProceeds = []; emit({ type: 'decision', component: 'workflow', decision: 'proceeds_unavailable', detail: stage.id }); }
            if (stage.verifiedProceeds.length) emit({ type: 'trace', details: { kind: 'workflow', label: `Verified proceeds of ${stage.id}`, status: 'success', output: JSON.stringify(stage.verifiedProceeds) } });
          }
          emit({ type: 'decision', component: 'workflow', decision: `stage_${stage.status}`, detail: JSON.stringify({ stage: stage.id, ticket: view.ticket.status }) });
          watched.get(stage.ticketId!)?.(); watched.delete(stage.ticketId!);
          delete stage.conversation;
          s.index++; s.status = 'running'; notify(s);
          continue;
        }
        if (signal.aborted) throw new Error('Workflow stopped or timed out.');
        const remainingBudget = workflowBudget - (s.tokensUsed ?? 0);
        if (remainingBudget <= 0) {
          emit({ type: 'decision', component: 'workflow', decision: 'budget_exceeded', detail: JSON.stringify({ limit: workflowBudget }) });
          throw new Error('The workflow token budget was exhausted; no further subtask was started.');
        }
        stage.status = 'working'; s.status = 'running'; notify(s);
        emit({ type: 'trace', details: { kind: 'workflow', label: `Stage ${s.index + 1} of ${s.stages.length}: ${stage.id}`, status: 'running', input: stage.task } });
        const input: WalletInput = {
          request: s.originalRequest, tokenAllowance: Math.min(stageBudget, remainingBudget), onTokensUsed: (tokens) => { s.tokensUsed = (s.tokensUsed ?? 0) + tokens; },
          // Every stage sees the chat context the request was made in ("same as before" may refer to it).
          history: stage.conversation ? [] : s.initialHistory,
          clarifications: s.clarifications,
          conversation: stage.conversation,
          taskId: stage.taskId, host: s.host,
          workflow: { rootId: s.id, organizedRequest: s.plan.organizedRequest, constraints: s.plan.constraints,
            activeSubtask: { id: stage.id, task: stage.task, dependsOn: stage.dependsOn },
            completed: s.stages.slice(0, s.index).map(({ id, task, status, summary, transactions, verifiedProceeds }) => ({ id, task, status, builderReport: summary,
              ...(transactions ? { transactions } : {}), ...(verifiedProceeds?.length ? { verifiedProceeds } : {}) })),
            remaining: s.stages.slice(s.index + 1).map(({ id, task }) => ({ id, task })),
            referenceOrigins: opts.origins(s.host, { request: s.originalRequest, clarifications: s.clarifications,
              stages: s.stages.map(({ task, summary, verifiedProceeds }) => ({ task, summary, verifiedProceeds })) }),
            prepareOnly: s.plan.mode !== 'send',
          },
          options: { signal, onEvent: (event) => {
            if (event.type === 'ticket_ready') { stage.ticketId = event.ticketId; stage.status = 'awaiting_execution'; s.status = 'awaiting_execution'; watch(s); if (event.title && !s.title) s.title = event.title; }
            if (event.type === 'simulation_ready') stage.simulationId = event.simulationId;
            if (event.type === 'ticket_ready' || event.type === 'simulation_ready') notify(s);
            emit(event.type === 'step' ? { ...event, index: s.index, total: s.stages.length } : event);
          } },
        };
        const result = await opts.agent.execute(input);
        // A concurrent /cancel wins over any late model result.
        if (opts.workflows.load(id)?.status === 'cancelled') return { runId: id, status: 'cancelled', text: 'Workflow cancelled.' };
        responses.push(result.text);
        if (result.title && !s.title) s.title = result.title;
        stage.ticketId ??= opts.published(stage.taskId);
        if (result.pendingTasks) {
          if (s.revisions >= 3 || s.plan.mode !== 'send') throw new Error('Pending-plan revision limit reached or preview is already combined.');
          const pendingIds = new Set(s.stages.slice(s.index + 1).flatMap((item) => item.subtaskIds ?? [item.id]));
          if (result.pendingTasks.length !== pendingIds.size || result.pendingTasks.some((item) => !pendingIds.has(item.id))) throw new Error('A revision must retain every pending objective and its stable ID.');
          const prefix = s.stages.slice(0, s.index + 1);
          const prefixIds = new Set(prefix.flatMap((item) => item.subtaskIds ?? [item.id]));
          const revised = validatePlan({ ...s.plan, subtasks: [...s.plan.subtasks.filter((t) => prefixIds.has(t.id)), ...result.pendingTasks] }, opts.maxSteps, planCheckFor(s.originalRequest));
          const pending = revised.subtasks.filter((t) => !prefixIds.has(t.id));
          s.stages = [...prefix, ...groupStages(pending, s.id, revised.mode, revised.atomicGroups)]; s.plan = revised; s.revisions++;
          emit({ type: 'decision', component: 'builder', decision: 'plan_revised', detail: JSON.stringify({ revision: s.revisions, pending: pending.map((t) => t.id) }) });
          emit({ type: 'trace', details: { kind: 'planner', label: `Plan revised by the builder (${s.revisions}/3)`, status: 'warning', output: JSON.stringify(pending) } });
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
        // Reported reasoning stays labelled; only transaction statuses and proceeds above are backend-verified.
        stage.summary = `Builder report: ${result.text}`;
        emit({ type: 'decision', component: 'workflow', decision: `stage_${stage.status}`, detail: JSON.stringify({ stage: stage.id, verified: false }) });
        delete stage.conversation;
        note(s, result.text);
        s.index++; notify(s);
      }
      return finish(s, responses, emit);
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
      emit({ type: 'decision', component: 'workflow', decision: stage?.ticketId ? 'awaiting_execution' : 'workflow_failed', detail: text.slice(0, 300) });
      note(s, text); notify(s);
      return { runId: id, status: stage?.ticketId ? 'completed' : 'failed', text };
    } finally { opts.workflows.release(id); controllers.delete(id); }
  }
  function dispatch(id: string, options?: ChatTurnOptions): Promise<ChatTurn> {
    if (closed) return Promise.resolve({ runId: id, status: 'cancelled', text: 'Server stopping.' });
    const existing = active.get(id);
    if (existing) return existing;
    const promise = advance(id, options).finally(() => { active.delete(id); });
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
    name: 'planned-wallet',
    async handle(text, host, options) {
      const started = Date.now();
      flowLog('planned-wallet', host, 'turn.start');
      try { return await handleTurn(text, host, options); }
      finally { flowLog('planned-wallet', host, 'turn.end', { ms: Date.now() - started }); }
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

  async function handleTurn(text: string, host: ChatHost, options: ChatTurnOptions): Promise<ChatTurn> {
    if (text.trim().toLowerCase() === '/cancel') {
      const s = opts.workflows.latest(host.chatSessionId, host.userId);
      return (s && unfinished(s) ? await cancel(s) : null) ?? { runId: null, status: 'cancelled', text: 'There is no active workflow.' };
    }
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
        options.onEvent({ type: 'resumed' });
        return await dispatch(previous.id, options);
      }
      const history = opts.store.loadRecentMessages(host.chatSessionId, opts.historyLimit);
      opts.store.ensureSession(host.chatSessionId);
      const id = opts.store.createRun(host.chatSessionId, text, { firewallVerdict: host.firewall.verdict, firewallTraceId: host.firewall.traceId });
      created = id;
      opts.store.appendMessage(host.chatSessionId, 'user', text, id, host.turnId);
      options.onEvent({ type: 'planning' });
      let plannerTokens = 0;
      let plan = await opts.planner({ request: text, history, clarifications: [], host, options, taskId: id,
        tokenAllowance: opts.plannerTokenBudget ?? stageBudget, onTokensUsed: (tokens) => { plannerTokens += tokens; } });
      if (options.signal.aborted) throw new Error('Planning stopped.');
      // Deterministic guard: a request made only of untrusted attachment evidence never authorizes sending.
      if (plan.mode === 'send' && !splitRequest(text).userText) {
        plan = { ...plan, mode: 'prepare' };
        options.onEvent({ type: 'decision', component: 'workflow', decision: 'evidence_only_downgraded_to_prepare' });
      }
      if (plan.mode !== 'send' && plan.mode !== 'answer' && explicitlyRequestsSend(text)) {
        plan = { ...plan, mode: 'send' };
        options.onEvent({ type: 'decision', component: 'workflow', decision: 'explicit_send_authorized' });
      }
      if (plan.mode === 'answer') {
        // Questions about the assistant and out-of-scope requests: no builder, no tools.
        const answer = plan.directAnswer ?? 'I can help with your wallet: balances, transfers, swaps, approvals and simulations.';
        opts.store.savePlan(id, { goal: plan.organizedRequest, direct_answer: answer, clarifying_question: null, reply_verdict: null, steps: [] });
        opts.store.finishRun(id, 'completed', answer, null);
        opts.store.appendMessage(host.chatSessionId, 'assistant', answer, id, host.turnId);
        return { runId: id, status: 'completed', text: answer };
      }
      const s: WorkflowState = { version: 1, id, host, originalRequest: text, plan, stages: groupStages(plan.subtasks, id, plan.mode, plan.atomicGroups), index: 0,
        status: 'running', clarifications: [], initialHistory: history, questionsAsked: 0, revisions: 0, updatedAt: Date.now(), tokensUsed: plannerTokens };
      opts.store.savePlan(id, { goal: plan.organizedRequest, direct_answer: null, clarifying_question: null, reply_verdict: null, steps: [] });
      notify(s);
      options.onEvent({ type: 'planned', steps: s.stages.length });
      if (s.stages.length < plan.subtasks.length) {
        options.onEvent({ type: 'trace', details: { kind: 'workflow', label: `${plan.subtasks.length} subtasks grouped into ${s.stages.length} execution stage(s)`, status: 'success',
          output: JSON.stringify(s.stages.map(({ id: stageId, subtaskIds, dependsOn }) => ({ stage: stageId, subtasks: subtaskIds, dependsOn }))) } });
      }
      return await dispatch(id, options);
    } catch {
      if (created) opts.store.finishRun(created, 'failed', null, 'planning_failed');
      return { runId: created ?? null, status: 'failed', text: 'Could not create a valid plan. Nothing was sent.' };
    } finally { sessions.delete(host.chatSessionId); }
  }
}
