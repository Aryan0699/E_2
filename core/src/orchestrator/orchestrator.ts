import { randomUUID } from 'node:crypto';

import { getConfig } from '../config/env.js';
import { getLogger, type Logger } from '../logger/logger.js';
import {
  SIMULATOR_ERROR_CODES,
  SimulatorError,
  hashExecutionIntent,
  parseExecutionIntent,
  type ExecutionIntent,
  type IntentHash,
  type SimulationReport,
} from '../simulator/index.js';
import {
  safeCount,
  safeReasonCode,
  safeRequestId,
  type DroppedStep,
  type HostOnlyRecord,
  type HostStepRecord,
  type IntegrityCheck,
  type OrchestratorResult,
  type OrchestratorRun,
  type OrchestratorStage,
} from './orchestrator.result.js';
import { intentToTransactionRequests } from '../domain/transaction-request.js';
import { selectExecutionSteps, type ExecutionStep } from '../domain/execution-intent.js';
import { RunTracer, type StageSpan } from './orchestrator.trace.js';
import { chatTrace, type ChatTraceDetails } from '../chat/chat-trace.js';
import { buildSimulationDigest } from './simulation-digest.js';
import { buildSimulationSummary } from './simulation-summary.js';
import type {
  GrantedApproval,
  HostContext,
  OrchestratorDependencies,
  PrePolicyDecision,
  SimulationSessionPort,
  UnresolvedExecutionIntent,
} from './orchestrator.types.js';


/** The run's shared state and stop helpers, built once per run and used by every phase. */
interface RunScope {
  readonly requestId: string;
  readonly hostOnly: HostOnlyRecord;
  readonly trace: RunTracer;
  /** Stops on an unexpected error. */
  readonly internal: (span: StageSpan, stage: OrchestratorStage, stepIndex: number | null, error: unknown) => OrchestratorResult;
  /** Stops on a mismatch between what was asked and what came back. */
  readonly integrity: (span: StageSpan, stage: OrchestratorStage, stepIndex: number | null, check: IntegrityCheck) => OrchestratorResult;
  /** Finishes a span as a deny and returns the (sanitized) reason code. */
  readonly deny: (span: StageSpan, value: unknown) => string;
  /** Runs one dependency call in its own span; a throw finishes the span as an error and rethrows. */
  readonly traced: <T>(span: StageSpan, call: () => Promise<T>) => Promise<T>;
}

interface SharedSessionState {
  session: SimulationSessionPort | undefined;
  startStepIndex: number;
  prefixSteps: HostStepRecord[];
  prefixReports: SimulationReport[];
}

/**
 * Every check passed for this exact intent and its ordered simulation reports.
 */
interface Checked {
  readonly status: 'checked';
  readonly resolved: ExecutionIntent;
  readonly reports: readonly SimulationReport[];
}

/**
 * Runs one request through the access layer. Both entry points share the same checks:
 *
 *   resolve → pre-batch policy (once, on every resolved step) → for each step N (strictly in order):
 *   [access ∥ pre-policy] → simulate steps 1..N → integrity; final successful candidate → post-policy
 *
 * Access, integrity and simulator infrastructure failures stop the run. prepare() may exclude eligible per-item
 * pre-policy denials. Batch post-policy runs once on a completed candidate; a denial blocks handoff.
 *
 * then
 *
 *   prepare()  → handoff: the checked request and its unsigned transactions, for the user's own wallet
 *                (browser/mobile) to approve, sign and send. Nothing is signed here. Use this when the user holds the
 *                keys, which is the normal case. A step that fails in simulation is removed and the remaining
 *                steps are checked again from scratch; the user then approves the reduced request.
 *   run()      → approval bound to the full intent hash → wallet adapter. Use this only when the host itself can
 *                approve and sign in-process (a server-owned wallet, the local development wallet).
 *
 * Simulation uses one private fork per request (a session): step N runs on top of steps 1..N-1, and the fork is
 * destroyed before approval or handoff.
 */
export class Orchestrator {
  readonly #deps: OrchestratorDependencies;
  readonly #log: Logger | undefined;
  readonly #logRaw: boolean;
  readonly #now: () => number;
  readonly #newRunId: () => string;

  constructor(dependencies: OrchestratorDependencies) {
    this.#deps = dependencies;
    // The shared logger (core/src/logger) unless the host injects one; set `logger: null` to disable logging.
    const logger = dependencies.logger === undefined ? getLogger() : dependencies.logger;
    this.#log = logger?.child({ module: 'orchestrator' });
    this.#logRaw = dependencies.logRawOutput ?? getConfig().orchestrator.logRaw;
    this.#now = dependencies.now ?? (() => performance.now());
    this.#newRunId = dependencies.newRunId ?? (() => randomUUID());
  }


  /** Checks, then approval and wallet in-process. See the class comment for when to use it. */
  run(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> {
    return this.#start(
      intent,
      context,
      async (scope, checked) => this.#approveAndExecute(scope, checked, context),
    );
  }

  /**
   * Checks, then stops with `awaiting_signature`: the user's wallet approves and signs outside this call. The
   * transactions to sign are in `hostOnly.handoff`; the model-facing result holds only codes and a simulation digest.
   */
  prepare(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> {
    return this.#start(intent, context, async (scope, checked) => this.#handoff(scope, checked), true);
  }

  async #start(
    intent: UnresolvedExecutionIntent,
    context: HostContext,
    finish: (scope: RunScope, checked: Checked) => Promise<OrchestratorResult>,
    selective = false,
  ): Promise<OrchestratorRun> {
    const requestId = safeRequestId(intent?.requestId);
    const runId = this.#newRunId();
    const hostOnly: HostOnlyRecord = {
      runId, requestId, steps: [],
      ...(context.executionMode === 'autopay' && context.autopaySessionRef ? { autopay: { sessionId: context.autopaySessionRef } } : {}),
    };
    let traceOutput: ((event: ChatTraceDetails) => void) | undefined;
    if (context.turnId) {
      try {
        if (chatTrace.hasTurn(context.userId, context.sessionId, context.turnId)) {
          const turnId = context.turnId;
          traceOutput = (event) => {
            try { chatTrace.append(context.userId, context.sessionId, turnId, event); }
            catch (error) { this.#log?.warn({ err: error, runId }, 'chat trace event unavailable'); }
          };
        }
      } catch (error) { this.#log?.warn({ err: error, runId }, 'chat trace unavailable'); }
    }
    const trace = new RunTracer(this.#log, this.#now, runId, requestId, traceOutput);
    const scope = createScope(requestId, hostOnly, trace);
    const started = this.#now();
    trace.runStarted();
    let result: OrchestratorResult;
    try {
      const checked = await this.#check(intent, context, scope, selective);
      result = checked.status === 'checked' ? await finish(scope, checked) : checked;
      if (hostOnly.simulation?.originalOutcomes) {
        result = { ...result, originalOutcomes: hostOnly.simulation.originalOutcomes.map((outcome) => ({
          ...outcome,
          reasonCode: outcome.reasonCode === null ? null : safeReasonCode(outcome.reasonCode),
        })) };
      }
    } catch (error) {
      // Defensive: every stage handles its own errors, so this is a bug in the orchestrator itself.
      this.#log?.error({ ...trace.ids, err: error }, 'orchestrator unhandled crash');
      hostOnly.error = error;
      result = { status: 'internal_error', requestId, stage: 'resolve', stepIndex: null };
    }
    trace.runFinished({
      status: result.status,
      stage: result.stage,
      stepIndex: 'stepIndex' in result ? result.stepIndex : null,
      durationMs: Math.max(0, Math.round(this.#now() - started)),
    });
    trace.runOutput(result);
    if (this.#logRaw) trace.runRawOutput(hostOnly);
    return { result, hostOnly };
  }

  /** Resolve, then every step's checks and simulation. Returns the checked request, or the result that stopped it. */
  async #check(
    intent: UnresolvedExecutionIntent,
    context: HostContext,
    scope: RunScope,
    selective: boolean,
  ): Promise<Checked | OrchestratorResult> {
    const { requestId, hostOnly, trace, internal, integrity, deny } = scope;

    // 1. Resolve references once. Everything after this works on the resolved, validated, frozen intent.
    const resolveSpan = trace.stage('resolve');
    let resolved: ExecutionIntent;
    try {
      const value = await attempt(() => this.#deps.resolver.materializeExecutionIntent(intent, context));
      resolved = deepFreeze(parseExecutionIntent(value));
    } catch (error) {
      return internal(resolveSpan, 'resolve', null, error);
    }
    hostOnly.resolvedIntent = resolved;
    const fullIntentHash = hashExecutionIntent(resolved);
    hostOnly.fullIntentHash = fullIntentHash;
    if (resolved.requestId !== intent.requestId) return integrity(resolveSpan, 'resolve', null, 'request_id');
    if (typeof intent.chainId === 'number' && resolved.chainId !== intent.chainId) {
      return integrity(resolveSpan, 'resolve', null, 'chain_id');
    }
    resolveSpan.finish({ decision: 'allow' });

    // Selective preparation checks recipients per step below, so one blocked recipient
    // can be excluded without denying unrelated transactions in the batch.
    if (!selective && this.#deps.policyEngine.evaluatePreflight) {
      const span = trace.stage('pre_policy');
      let decision;
      try { decision = await attempt(() => this.#deps.policyEngine.evaluatePreflight!(resolved, context)); }
      catch (error) { return internal(span, 'pre_policy', null, error); }
      if (decision.allowed !== true) {
        const reasonCode = deny(span, decision);
        return { status: 'pre_policy_denied', requestId, stage: 'pre_policy',
          stepIndex: decision.stepIndex ?? null, reasonCode, ...policyMessage(decision) };
      }
      span.finish({ decision: 'allow' });
    }

    return selective ? this.#checkEligible(resolved, context, scope) : this.#checkBatch(resolved, fullIntentHash, context, scope);
  }

  /** Remove only actual item failures, then validate the remaining ordered batch on one private fork. */
  async #checkEligible(original: ExecutionIntent, context: HostContext, scope: RunScope): Promise<Checked | OrchestratorResult> {
    const { hostOnly, trace } = scope;
    let candidate = original;
    let positions = original.steps.map((_, index) => index + 1);
    const removed = new Map<number, DroppedStep & { report?: SimulationReport; policy?: PrePolicyDecision }>();
    let session: SimulationSessionPort | undefined;
    let previousCandidate: ExecutionIntent | undefined;
    let previousSteps: HostStepRecord[] = [];
    let previousReports: SimulationReport[] = [];
    const finish = (result: Checked | OrchestratorResult): Checked | OrchestratorResult => {
      const executable = result.status === 'checked';
      const droppedSteps = [...removed.values()].sort((a, b) => a.stepIndex - b.stepIndex);
      hostOnly.droppedSteps = droppedSteps;
      hostOnly.plan = { originalStepCount: original.steps.length, keptSteps: executable ? [...positions] : [], droppedSteps: droppedSteps.map(({ report: _report, policy: _policy, ...step }) => step) };
      if (!removed.size) return result;
      const outcomes = original.steps.map((_, index) => {
        const position = index + 1;
        const dropped = removed.get(position);
        const offset = positions.indexOf(position);
        const simulated = offset >= 0 ? hostOnly.simulation?.steps[offset] : undefined;
        return { step: position, status: dropped?.simulated?.status ?? (dropped ? 'rejected' : simulated?.status ?? 'not_run'),
          reasonCode: dropped?.reasonCode ?? simulated?.reasonCode ?? null,
          executableStep: executable && offset >= 0 ? offset + 1 : null };
      });
      if (hostOnly.simulation) hostOnly.simulation = { ...hostOnly.simulation, originalOutcomes: outcomes };
      if (result.status === 'checked') return result;
      return { ...originalNumbering(result, positions), originalOutcomes: outcomes };
    };

    try {
      for (;;) {
        let prefixLength = 0;
        let prefixSteps: HostStepRecord[] = [];
        let prefixReports: SimulationReport[] = [];
        if (session && previousCandidate) {
          if (session.rewindTo) {
            prefixLength = reusablePrefixLength(previousCandidate, candidate, previousSteps, previousReports);
            const rewindSpan = trace.stage('simulate', Math.min(prefixLength + 1, candidate.steps.length));
            try {
              const rebuilt = await session.rewindTo(prefixLength, candidate);
              prefixSteps = previousSteps.slice(0, prefixLength).map((step) => ({ ...step }));
              prefixReports = previousReports.slice(0, prefixLength);
              if (rebuilt && prefixLength > 0) {
                const frozen = deepFreeze(rebuilt);
                prefixReports[prefixLength - 1] = frozen;
                prefixSteps[prefixLength - 1] = { ...prefixSteps[prefixLength - 1]!, report: frozen };
              }
              rewindSpan.finish({ decision: 'allow' });
            } catch (error) {
              if (!(error instanceof SimulatorError)) return finish(scope.internal(rewindSpan, 'simulate', prefixLength + 1, error));
              hostOnly.error = error;
              const isStandard = SIMULATOR_ERROR_CODES.includes(error.code);
              const errorCode = isStandard ? error.code : 'INTERNAL_ERROR';
              rewindSpan.finish({ decision: 'error', errorCode, error });
              return finish({
                status: 'simulation_failed',
                requestId: scope.requestId,
                stage: 'simulate',
                stepIndex: prefixLength + 1,
                failedStep: null,
                errorCode,
                retryable: error.retryable === true,
              });
            }
          } else {
            await session.close().catch(() => undefined);
            session = undefined;
          }
        }

        // Do not carry an earlier candidate's summary, warnings or hash into its replacement.
        hostOnly.steps.length = 0;
        delete hostOnly.simulation;
        delete hostOnly.executableReports;
        delete hostOnly.preBatchPolicy;
        const sessionState: SharedSessionState = {
          session,
          startStepIndex: prefixLength + 1,
          prefixSteps,
          prefixReports,
        };
        const result = await this.#checkSteps(candidate, hashExecutionIntent(candidate), context, scope, sessionState);
        session = sessionState.session;
        if (result.status === 'checked') {
          // Aggregate limits apply once to the final surviving candidate. A denial never removes more items.
          if (this.#deps.policyEngine.evaluatePreBatch) {
            const span = trace.stage('pre_policy');
            let decision;
            try { decision = await attempt(() => this.#deps.policyEngine.evaluatePreBatch!(candidate, context)); }
            catch (error) { return finish(scope.internal(span, 'pre_policy', null, error)); }
            hostOnly.preBatchPolicy = decision;
            if (decision?.allowed !== true) {
              const reasonCode = scope.deny(span, decision);
              return finish({ status: 'pre_policy_denied', requestId: scope.requestId, stage: 'pre_policy',
                stepIndex: null, reasonCode, ...policyMessage(decision) });
            }
            span.finish({ decision: 'allow' });
          }
          if (removed.size) hostOnly.executableReports = result.reports;
          return finish(result);
        }
        const itemDenied = result.status === 'pre_policy_denied' && result.stepIndex !== null
          && ['transaction_limit_exceeded', 'unsupported_operation', 'recipient_blocked'].includes(result.reasonCode);
        const failed = result.status === 'simulation_failed' && result.errorCode === null ? result.failedStep
          : itemDenied && result.status === 'pre_policy_denied' ? result.stepIndex : null;
        if (failed === null || failed < 1 || failed > candidate.steps.length || candidate.steps.some((step) => step.nonce !== undefined)
          // A contract plan is all-or-nothing: dropping e.g. the governor would leave a half-built DAO.
          || candidate.steps.some((step) => step.kind === 'contract_deploy' || step.kind === 'contract_setup')) {
          return finish(result);
        }
        const report = hostOnly.steps.findLast((step) => step.report !== undefined)?.report;
        const simulated = itemDenied ? undefined : report?.steps[failed - 1];
        const txn = candidate.steps[failed - 1]!;
        const position = positions[failed - 1]!;
        const reasonCode = itemDenied && result.status === 'pre_policy_denied' ? result.reasonCode
          : simulated?.reasonCode ? safeReasonCode(simulated.reasonCode) : 'step_failed';
        removed.set(position, { stepIndex: position, kind: txn.kind, to: txn.to, value: txn.value, data: txn.data,
          reasonCode, simulated: simulated ? { status: simulated.status, gasUsed: simulated.gasUsed, gasCost: simulated.estimatedGasCost } : null,
          ...(report ? { report } : {}),
          ...(itemDenied && hostOnly.steps.at(-1)?.prePolicy ? { policy: hostOnly.steps.at(-1)!.prePolicy! } : {}) });
        // A failed prerequisite excludes only its descendants, including transitive approval chains.
        for (const n of positions) {
          const dependent = original.steps[n - 1]!;
          if (!removed.has(n) && dependent.dependsOn?.some((parent) => removed.has(parent))) {
            removed.set(n, { stepIndex: n, kind: dependent.kind, to: dependent.to, value: dependent.value, data: dependent.data,
              reasonCode: 'dependency_failed', simulated: null });
          }
        }
        const remaining = positions.filter((n) => !removed.has(n));
        if (!remaining.length) return finish(result);
        previousCandidate = candidate;
        previousSteps = [...hostOnly.steps];
        previousReports = hostOnly.steps.map((s) => s.report).filter((r): r is SimulationReport => r !== undefined);
        positions = remaining;
        candidate = deepFreeze(parseExecutionIntent({ ...original, steps: selectExecutionSteps(original.steps, positions) }));
        trace.stepDropped({ stepIndex: position, reasonCode, remainingSteps: positions.length });
      }
    } finally {
      if (session) {
        const closeStarted = this.#now();
        let closed = true;
        await session.close().catch(() => {
          closed = false;
        });
        trace.sessionClosed({
          decision: closed ? 'allow' : 'error',
          durationMs: Math.max(0, Math.round(this.#now() - closeStarted)),
        });
      }
    }
  }

  async #checkBatch(resolved: ExecutionIntent, fullIntentHash: IntentHash, context: HostContext, scope: RunScope): Promise<Checked | OrchestratorResult> {
    const { hostOnly, trace, internal, deny, requestId } = scope;
    // A complete-prompt limit must run once on all resolved steps, before any
    // individual step is simulated. The detailed result stays host-only.
    if (this.#deps.policyEngine.evaluatePreBatch) {
      const batchSpan = trace.stage('pre_policy');
      let batchDecision;
      try {
        batchDecision = await attempt(() => this.#deps.policyEngine.evaluatePreBatch!(resolved, context));
      } catch (error) {
        return internal(batchSpan, 'pre_policy', null, error);
      }
      hostOnly.preBatchPolicy = batchDecision;
      if (batchDecision?.allowed !== true) {
        const reasonCode = deny(batchSpan, batchDecision);
        return { status: 'pre_policy_denied', requestId, stage: 'pre_policy', stepIndex: null, reasonCode, ...policyMessage(batchDecision) };
      }
      batchSpan.finish({ decision: 'allow' });
    }

    return this.#checkSteps(resolved, fullIntentHash, context, scope);
  }

  /** Every step's checks and simulation, strictly in order, on one private fork. */
  async #checkSteps(
    resolved: ExecutionIntent,
    fullIntentHash: IntentHash,
    context: HostContext,
    scope: RunScope,
    sharedSession?: SharedSessionState,
  ): Promise<Checked | OrchestratorResult> {
    const { requestId, hostOnly, trace, internal, integrity, deny, traced } = scope;

    // Steps, strictly one after another.
    const reports: SimulationReport[] = sharedSession ? [...sharedSession.prefixReports] : [];
    if (sharedSession) hostOnly.steps.push(...sharedSession.prefixSteps);
    const startStepIndex = sharedSession?.startStepIndex ?? 1;
    const postPolicyFailures: Array<{ stepIndex: number; reasonCode: string; message?: string; policyId?: number }> = [];
    let session: SimulationSessionPort | undefined = sharedSession?.session;
    try {
      for (let stepIndex = startStepIndex; stepIndex <= resolved.steps.length; stepIndex += 1) {
        const step: HostStepRecord = { stepIndex };
        hostOnly.steps.push(step);
        const stepStarted = this.#now();
        const input = { stepIndex, resolvedIntent: resolved };

        // a. Access and pre-policy for this step, concurrently. Both must finish; either deny or throw stops.
        const accessSpan = trace.stage('access', stepIndex);
        const preSpan = trace.stage('pre_policy', stepIndex);
        const [access, prePolicy] = await Promise.allSettled([
          traced(accessSpan, () => this.#deps.accessLayer.checkStep(input, context)),
          traced(preSpan, () => this.#deps.policyEngine.evaluatePreSimulation(input, context)),
        ]);
        if (access.status === 'rejected') {
          if (prePolicy.status === 'fulfilled') preSpan.finish({ decision: prePolicy.value?.allowed === true ? 'allow' : 'deny' });
          return internal(accessSpan, 'access', stepIndex, access.reason);
        }
        if (prePolicy.status === 'rejected') {
          accessSpan.finish({ decision: access.value?.allowed === true ? 'allow' : 'deny' });
          return internal(preSpan, 'pre_policy', stepIndex, prePolicy.reason);
        }
        step.access = access.value;
        step.prePolicy = prePolicy.value;
        if (access.value?.allowed !== true) {
          if (prePolicy.value?.allowed === true) preSpan.finish({ decision: 'allow' });
          else deny(preSpan, prePolicy.value);
          const reasonCode = deny(accessSpan, access.value);
          return { status: 'access_denied', requestId, stage: 'access', stepIndex, reasonCode };
        }
        accessSpan.finish({ decision: 'allow' });
        if (prePolicy.value?.allowed !== true) {
          const reasonCode = deny(preSpan, prePolicy.value);
          return { status: 'pre_policy_denied', requestId, stage: 'pre_policy', stepIndex, reasonCode, ...policyMessage(prePolicy.value) };
        }

        // b. Verify pre-policy hash binding against the canonical intent hash.
        const cumulativeIntent = deepFreeze({ ...resolved, steps: resolved.steps.slice(0, stepIndex) });
        if (prePolicy.value.intentHash !== undefined && prePolicy.value.intentHash !== fullIntentHash) {
          return integrity(preSpan, 'pre_policy', stepIndex, 'pre_policy_hash');
        }
        preSpan.finish({ decision: 'allow' });

        // c. Simulate step N on this request's private fork (opened on first use).
        const simulateSpan = trace.stage('simulate', stepIndex);
        const txn = resolved.steps[stepIndex - 1]!;
        let report: SimulationReport;
        try {
          if (!session) {
            const openStarted = this.#now();
            session = await this.#deps.simulator.openSession(resolved);
            if (sharedSession) sharedSession.session = session;
            trace.sessionOpened({
              stepIndex,
              ...(session.fork?.pid === undefined ? {} : { forkPid: session.fork.pid }),
              ...(session.fork?.port === undefined ? {} : { forkPort: session.fork.port }),
              durationMs: Math.max(0, Math.round(this.#now() - openStarted)),
            });
            if (session.stepCount !== resolved.steps.length) {
              return internal(simulateSpan, 'simulate', stepIndex, new Error('session step count mismatch'));
            }
          }
          report = deepFreeze(await session.runStep(stepIndex));
        } catch (error) {
          if (!(error instanceof SimulatorError)) return internal(simulateSpan, 'simulate', stepIndex, error);
          hostOnly.error = error;
          const isStandard = SIMULATOR_ERROR_CODES.includes(error.code);
          const errorCode = isStandard ? error.code : 'INTERNAL_ERROR';
          simulateSpan.finish({
            decision: 'error',
            errorCode,
            ...(!isStandard ? { originalErrorCode: error.code } : {}),
            error,
          });
          return {
            status: 'simulation_failed',
            requestId,
            stage: 'simulate',
            stepIndex,
            failedStep: null,
            errorCode,
            retryable: error.retryable === true,
          };
        }
        step.report = report;
        reports.push(report);

        // d. The report must bind to the canonical intent hash, this session, and this step index.
        if (report?.intentHash !== fullIntentHash) return integrity(simulateSpan, 'simulate', stepIndex, 'report_hash');
        if (session.sessionId !== undefined && report.sessionId !== session.sessionId) {
          return integrity(simulateSpan, 'simulate', stepIndex, 'report_hash');
        }
        const own = report.steps?.[stepIndex - 1];
        if (!own || own.index !== stepIndex || own.kind !== txn.kind
          || report.requestId !== resolved.requestId || report.chain.chainId !== resolved.chainId
          || report.account.address.toLowerCase() !== resolved.account.address.toLowerCase()
          || report.account.type !== resolved.account.type
          || report.steps.some((item, offset) => item.index !== offset + 1
            || item.kind !== resolved.steps[offset]?.kind
            || (offset >= stepIndex && item.status !== 'not_run')
            || (offset < stepIndex - 1 && item.status !== reports[offset]?.steps[offset]?.status))
          || own.status === 'not_run'
          || (report.outcome.allSucceeded && report.steps.length !== stepIndex)) {
          return integrity(simulateSpan, 'simulate', stepIndex, 'report_hash');
        }
        trace.simulationStep(report, stepIndex);

        // e. Decide on the outcome only; reason codes and notices go to post-policy untouched.
        if (report.outcome?.allSucceeded !== true) {
          const failedStep = safeCount(report.outcome?.failedStep, resolved.steps.length);
          simulateSpan.finish({ decision: 'deny', reasonCode: 'step_failed' });
          return {
            status: 'simulation_failed',
            requestId,
            stage: 'simulate',
            stepIndex,
            failedStep,
            errorCode: null,
            retryable: false,
          };
        }
        simulateSpan.finish({ decision: 'allow' });

        if (stepIndex < resolved.steps.length) { step.durationMs = Math.max(0, Math.round(this.#now() - stepStarted)); continue; }
        // The active cumulative gas rule is evaluated on the final candidate.
        const postSpan = trace.stage('post_policy', stepIndex);
        let postPolicy;
        try {
          postPolicy = await attempt(() => this.#deps.policyEngine.evaluatePostSimulation(
            { stepIndex, resolvedIntent: resolved, cumulativeIntent, report },
            context,
          ));
        } catch (error) {
          return internal(postSpan, 'post_policy', stepIndex, error);
        }
        step.postPolicy = postPolicy;
        if (postPolicy?.allowed !== true) {
          const reasonCode = deny(postSpan, postPolicy);
          postPolicyFailures.push({ stepIndex, reasonCode, ...policyMessage(postPolicy) });
          step.durationMs = Math.max(0, Math.round(this.#now() - stepStarted));
          continue;
        }
        postSpan.finish({ decision: 'allow' });
        step.durationMs = Math.max(0, Math.round(this.#now() - stepStarted));
      }
      // If all surviving steps were already in the reusable prefix, still run final batch post-policy.
      if (startStepIndex > resolved.steps.length && resolved.steps.length > 0) {
        const lastIndex = resolved.steps.length;
        const lastReport = reports[lastIndex - 1];
        if (!lastReport) return internal(trace.stage('post_policy', lastIndex), 'post_policy', lastIndex, new Error('missing prefix report'));
        if (lastReport.intentHash !== fullIntentHash) {
          return integrity(trace.stage('simulate', lastIndex), 'simulate', lastIndex, 'report_hash');
        }
        const postSpan = trace.stage('post_policy', lastIndex);
        let postPolicy;
        try {
          postPolicy = await attempt(() => this.#deps.policyEngine.evaluatePostSimulation(
            { stepIndex: lastIndex, resolvedIntent: resolved, cumulativeIntent: resolved, report: lastReport },
            context,
          ));
        } catch (error) {
          return internal(postSpan, 'post_policy', lastIndex, error);
        }
        const lastStep = hostOnly.steps[lastIndex - 1];
        if (lastStep) lastStep.postPolicy = postPolicy;
        if (postPolicy?.allowed !== true) {
          const reasonCode = deny(postSpan, postPolicy);
          postPolicyFailures.push({ stepIndex: lastIndex, reasonCode, ...policyMessage(postPolicy) });
        } else {
          postSpan.finish({ decision: 'allow' });
        }
      }
    } finally {
      // Per-step view of the simulation, for the run's record (host only). Built on every path that simulated.
      try {
        const summary = buildSimulationSummary(reports, session?.fork);
        if (summary) hostOnly.simulation = summary;
      } catch {
        // Reports failed the integrity checks above; the record keeps the raw reports only.
      }
      // When owned by #checkBatch, destroy the fork here; when owned by #checkEligible, its finally closes it.
      if (!sharedSession && session) {
        const closeStarted = this.#now();
        let closed = true;
        await session.close().catch(() => {
          closed = false;
        });
        trace.sessionClosed({
          decision: closed ? 'allow' : 'error',
          durationMs: Math.max(0, Math.round(this.#now() - closeStarted)),
        });
      }
    }

    // Every post-policy denial was collected; any one of them stops the run, for prepare() and run() alike.
    if (postPolicyFailures.length > 0) {
      // The stored run names the full request these decisions were about.
      hostOnly.fullIntentHash = hashExecutionIntent(resolved);
      const first = postPolicyFailures[0]!;
      return {
        status: 'post_policy_denied', requestId, stage: 'post_policy',
        stepIndex: first.stepIndex, reasonCode: first.reasonCode, ...policyMessage(first), failures: postPolicyFailures,
      };
    }

    return {
      status: 'checked',
      resolved,
      reports: Object.freeze([...reports]),
    };
  }

  /** prepare(): hand the checked request to the user's wallet. Nothing is approved or signed here. */
  async #handoff(scope: RunScope, checked: Checked): Promise<OrchestratorResult> {
    const { requestId, hostOnly, trace, internal } = scope;
    const { resolved, reports } = checked;
    const span = trace.stage('handoff');
    try {
      const intentHash = hashExecutionIntent(resolved);
      hostOnly.fullIntentHash = intentHash;
      const simulatedBlock = reports[0]?.chain?.blockNumber;
      if (typeof simulatedBlock !== 'string' || !/^(0|[1-9][0-9]*)$/.test(simulatedBlock)) {
        return internal(span, 'handoff', null, new Error('simulation report has no fork block'));
      }
      const handoff = deepFreeze({
        plan: hostOnly.plan ?? { originalStepCount: resolved.steps.length, keptSteps: resolved.steps.map((_, i) => i+1), droppedSteps: [] },
        intentHash,
        chainId: resolved.chainId,
        simulatedBlock,
        account: resolved.account,
        transactionRequests: intentToTransactionRequests(resolved),
      });
      const simulation = buildSimulationDigest(reports);
      if (!simulation) return internal(span, 'handoff', null, new Error('no simulation reports'));
      hostOnly.handoff = handoff;
      span.finish({ decision: 'allow' });
      return {
        status: 'awaiting_signature',
        requestId,
        stage: 'handoff',
        ticketId: hostOnly.runId,
        stepCount: handoff.transactionRequests.length,
        droppedSteps: handoff.plan.droppedSteps.map(({ stepIndex, reasonCode }) => ({ stepIndex, reasonCode })),
        simulation: { ...simulation, steps: simulation.steps.map((step) => ({ ...step, stepIndex: handoff.plan.keptSteps[step.stepIndex - 1] ?? step.stepIndex })) },
      };
    } catch (error) {
      return internal(span, 'handoff', null, error);
    }
  }

  /** run(): approval bound to the full intent, then the wallet adapter, in-process. */
  async #approveAndExecute(scope: RunScope, checked: Checked, context: HostContext): Promise<OrchestratorResult> {
    const { requestId, hostOnly, trace, internal, integrity, deny } = scope;
    const { resolved, reports } = checked;

    // Approval is bound to the full intent, never to a per-step hash.
    const fullIntentHash: IntentHash = hashExecutionIntent(resolved);
    hostOnly.fullIntentHash = fullIntentHash;
    const approvalSpan = trace.stage('approval');
    let approval;
    try {
      approval = await attempt(() => this.#deps.approvalManager.requestApproval(
        { resolvedIntent: resolved, intentHash: fullIntentHash, reports },
        context,
      ));
    } catch (error) {
      return internal(approvalSpan, 'approval', null, error);
    }
    hostOnly.approval = approval;
    if (approval?.approved !== true) {
      const reasonCode = deny(approvalSpan, approval);
      return { status: 'approval_rejected', requestId, stage: 'approval', reasonCode };
    }
    if (approval.intentHash !== fullIntentHash) return integrity(approvalSpan, 'approval', null, 'approval_hash');
    approvalSpan.finish({ decision: 'allow' });

    // Only now may the user's wallet sign and send.
    const stepCount = resolved.steps.length;
    const executeSpan = trace.stage('execute');
    let wallet;
    try {
      wallet = await attempt(() => this.#deps.walletExecutionAdapter.execute(
        resolved,
        Object.freeze({ ...approval }) as GrantedApproval,
        context,
      ));
    } catch (error) {
      // Some steps may already be on chain; the host record and wallet logs hold the details.
      hostOnly.error = error;
      executeSpan.finish({ decision: 'error', reasonCode: 'wallet_error' });
      return {
        status: 'execution_failed',
        requestId,
        stage: 'execute',
        stepIndex: null,
        executedSteps: null,
        reasonCode: 'wallet_error',
      };
    }
    hostOnly.wallet = wallet;
    const executedSteps = safeCount(wallet?.executedSteps, stepCount);
    if (wallet?.ok === true && executedSteps === stepCount) {
      executeSpan.finish({ decision: 'allow' });
      return { status: 'execution_succeeded', requestId, stage: 'execute', executedSteps };
    }
    const failedStep = wallet?.ok === false ? safeCount(wallet.failedStep, stepCount) : null;
    const reasonCode = wallet?.ok === false ? safeReasonCode(wallet.reasonCode) : 'incomplete_execution';
    executeSpan.finish({ decision: 'deny', reasonCode });
    return {
      status: 'execution_failed',
      requestId,
      stage: 'execute',
      stepIndex: failedStep === 0 ? null : failedStep,
      executedSteps,
      reasonCode,
    };
  }
}

export function createOrchestrator(dependencies: OrchestratorDependencies): Orchestrator {
  return new Orchestrator(dependencies);
}

/** Calls a dependency so that a synchronous throw becomes a rejection. */
function attempt<T>(call: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve) => resolve(call()));
}

/** Dependencies share these objects; freezing stops one of them changing what the next one sees. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Only fixed-format policy metadata is forwarded to the final result. */
function policyMessage(value: unknown): { message?: string; policyId?: number } {
  const decision = value as { message?: unknown; policyId?: unknown } | undefined;
  const message = decision?.message;
  const policyId = decision?.policyId;
  return {
    ...(typeof message === 'string' && message.length > 0 ? { message } : {}),
    ...(typeof policyId === 'number' && Number.isSafeInteger(policyId) && policyId >= 0 ? { policyId } : {}),
  };
}

function createScope(requestId: string, hostOnly: HostOnlyRecord, trace: RunTracer): RunScope {
  return {
    requestId,
    hostOnly,
    trace,
    internal: (span, stage, stepIndex, error) => {
      hostOnly.error = error;
      span.finish({ decision: 'error', status: 'internal_error', error });
      return { status: 'internal_error', requestId, stage, stepIndex };
    },
    integrity: (span, stage, stepIndex, check) => {
      span.finish({ decision: 'deny', reasonCode: `integrity_${check}` });
      return { status: 'integrity_failed', requestId, stage, stepIndex, check };
    },
    deny: (span, value) => {
      const reasonCode = safeReasonCode((value as { reasonCode?: unknown } | undefined)?.reasonCode);
      span.finish({ decision: 'deny', reasonCode });
      return reasonCode;
    },
    traced: async (span, call) => {
      try {
        return await attempt(call);
      } catch (error) {
        span.finish({ decision: 'error' });
        throw error;
      }
    },
  };
}

/** Failures from a reduced attempt still identify the user's original item positions. */
function originalNumbering(result: OrchestratorResult, positions: readonly number[]): OrchestratorResult {
  const mapped = { ...result,
    ...('stepIndex' in result && result.stepIndex !== null ? { stepIndex: positions[result.stepIndex - 1] ?? result.stepIndex } : {}),
    ...('failedStep' in result && result.failedStep !== null ? { failedStep: positions[result.failedStep - 1] ?? result.failedStep } : {}),
    ...('failures' in result ? { failures: result.failures.map((failure) => ({ ...failure, stepIndex: positions[failure.stepIndex - 1] ?? failure.stepIndex })) } : {}),
  };
  return mapped as OrchestratorResult;
}

function sameExecutableStep(a: ExecutionStep, b: ExecutionStep): boolean {
  if (a.kind !== b.kind || a.to.toLowerCase() !== b.to.toLowerCase() || a.value !== b.value || a.data !== b.data) return false;
  if (a.nonce !== b.nonce || a.gas !== b.gas
    || a.fees?.maxFeePerGas !== b.fees?.maxFeePerGas
    || a.fees?.maxPriorityFeePerGas !== b.fees?.maxPriorityFeePerGas) return false;
  const depsA = a.dependsOn ?? [];
  const depsB = b.dependsOn ?? [];
  return depsA.length === depsB.length && depsA.every((dep, idx) => dep === depsB[idx]);
}

function reusablePrefixLength(
  previousCandidate: ExecutionIntent,
  nextCandidate: ExecutionIntent,
  previousSteps: readonly HostStepRecord[],
  previousReports: readonly SimulationReport[],
): number {
  const limit = Math.min(previousCandidate.steps.length, nextCandidate.steps.length, previousSteps.length, previousReports.length);
  let prefix = 0;
  for (let i = 0; i < limit; i += 1) {
    if (!sameExecutableStep(previousCandidate.steps[i]!, nextCandidate.steps[i]!)) break;
    const step = previousSteps[i]!;
    const report = previousReports[i]!;
    if (step.access?.allowed !== true || step.prePolicy?.allowed !== true || report.outcome.allSucceeded !== true) break;
    prefix += 1;
  }
  return prefix;
}
