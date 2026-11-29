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
  type HostOnlyRecord,
  type HostStepRecord,
  type IntegrityCheck,
  type DroppedStep,
  type OrchestratorResult,
  type OrchestratorRun,
  type OrchestratorStage,
  type StepPlan,
} from './orchestrator.result.js';
import { intentToTransactionRequests } from '../domain/transaction-request.js';
import { RunTracer, type StageSpan } from './orchestrator.trace.js';
import { buildSimulationDigest } from './simulation-digest.js';
import { buildSimulationSummary } from './simulation-summary.js';
import type {
  GrantedApproval,
  HostContext,
  OrchestratorDependencies,
  SimulationSessionPort,
  UnresolvedExecutionIntent,
} from './orchestrator.types.js';

const MAX_STEPS = 10;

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

/**
 * Every check passed: the checked intent (after any dropped steps) and one report per step (reports[N-1] covers
 * steps 1..N). `plan` maps its steps back to the proposal's numbering.
 */
interface Checked {
  readonly status: 'checked';
  readonly resolved: ExecutionIntent;
  readonly reports: readonly SimulationReport[];
  readonly plan: StepPlan;
}

interface CheckOptions {
  /** prepare(): remove a step that fails in simulation and check the rest again (see #checkDroppingFailures). */
  readonly dropFailedSteps: boolean;
}

/**
 * Runs one request through the access layer. Both entry points share the same checks:
 *
 *   resolve → pre-batch policy (once, on every resolved step) → for each step N (strictly in order):
 *   [access ∥ pre-policy] → simulate steps 1..N → integrity → post-policy
 *
 * Pre-policy, access, integrity and simulator failures stop the run at once. Post-policy denials are collected
 * while later steps still run, and the run then stops with all of them (post_policy_denied, `failures`).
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
      { dropFailedSteps: false },
      async (scope, checked) => this.#approveAndExecute(scope, checked, context),
    );
  }

  /**
   * Checks, then stops with `awaiting_signature`: the user's wallet approves and signs outside this call. The
   * transactions to sign are in `hostOnly.handoff`; the model-facing result holds only codes and a simulation digest.
   */
  prepare(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> {
    return this.#start(intent, context, { dropFailedSteps: true }, async (scope, checked) => this.#handoff(scope, checked));
  }

  async #start(
    intent: UnresolvedExecutionIntent,
    context: HostContext,
    options: CheckOptions,
    finish: (scope: RunScope, checked: Checked) => Promise<OrchestratorResult>,
  ): Promise<OrchestratorRun> {
    const requestId = safeRequestId(intent?.requestId);
    const runId = this.#newRunId();
    const hostOnly: HostOnlyRecord = { runId, requestId, steps: [] };
    const trace = new RunTracer(this.#log, this.#now, runId, requestId);
    const scope = createScope(requestId, hostOnly, trace);
    const started = this.#now();
    trace.runStarted();
    let result: OrchestratorResult;
    try {
      const checked = await this.#check(intent, context, scope, options);
      result = checked.status === 'checked' ? await finish(scope, checked) : checked;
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
    options: CheckOptions,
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
    if (resolved.requestId !== intent.requestId) return integrity(resolveSpan, 'resolve', null, 'request_id');
    if (typeof intent.chainId === 'number' && resolved.chainId !== intent.chainId) {
      return integrity(resolveSpan, 'resolve', null, 'chain_id');
    }
    resolveSpan.finish({ decision: 'allow' });

    // In-process run() keeps its all-or-none pre-batch contract. prepare() evaluates aggregate
    // limits after exclusions, once the final executable candidate has been established.
    if (!options.dropFailedSteps && this.#deps.policyEngine.evaluatePreBatch) {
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

    return options.dropFailedSteps
      ? this.#checkDroppingFailures(resolved, context, scope)
      : this.#checkSteps(resolved, context, scope);
  }

  /**
   * prepare(): like #checkSteps, but a step that fails in simulation is removed and the remaining steps are checked
   * again from the start: access, policies and a fresh simulation, because removing a step changes both the state
   * later steps run on and the totals the policies judge. Repeats until every remaining step passes.
   *
   * Simulation failures and explicit per-item policy denials can be removed. Aggregate rules never select extra
   * items to drop. Access, chain/account, invalid-policy, simulator and integrity failures still stop the run. A
   * request whose steps pin nonces cannot be reduced (the nonces must stay consecutive), nor can a request with a
   * single step left. Step numbers in every result are the proposal's original ones.
   */
  async #checkDroppingFailures(
    resolved: ExecutionIntent,
    context: HostContext,
    scope: RunScope,
  ): Promise<Checked | OrchestratorResult> {
    const { hostOnly, trace } = scope;
    const originalStepCount = resolved.steps.length;
    let candidate = resolved;
    let kept: number[] = resolved.steps.map((_, offset) => offset + 1);
    const dropped: DroppedStep[] = [];

    for (;;) {
      const outcome = await this.#checkSteps(candidate, context, scope);
      if (outcome.status === 'checked') {
        // Aggregate limits concern the final executable subset, never an arbitrary prefix or discarded items.
        if (this.#deps.policyEngine.evaluatePreBatch) {
          const span = trace.stage('pre_policy');
          let decision;
          try {
            decision = await attempt(() => this.#deps.policyEngine.evaluatePreBatch!(candidate, context));
          } catch (error) {
            return scope.internal(span, 'pre_policy', null, error);
          }
          hostOnly.preBatchPolicy = decision;
          if (decision?.allowed !== true) {
            const reasonCode = scope.deny(span, decision);
            return { status: 'pre_policy_denied', requestId: scope.requestId, stage: 'pre_policy', stepIndex: null,
              reasonCode, ...policyMessage(decision) };
          }
          span.finish({ decision: 'allow' });
        }
        return { ...outcome, plan: { originalStepCount, keptSteps: kept, droppedSteps: dropped } };
      }
      // Only explicit item rules are skippable. Access, malformed policy data, chain/account restrictions,
      // infrastructure failures and aggregate denials still stop the batch.
      const itemDenied = outcome.status === 'pre_policy_denied' && outcome.stepIndex !== null
        && ['recipient_blocked', 'transaction_limit_exceeded', 'unsupported_operation'].includes(outcome.reasonCode);
      const failed = outcome.status === 'simulation_failed' && outcome.errorCode === null ? outcome.failedStep
        : itemDenied && outcome.status === 'pre_policy_denied' ? outcome.stepIndex : null;
      const reducible = failed !== null && failed >= 1 && failed <= candidate.steps.length
        && candidate.steps.length > 1
        && candidate.steps.every((step) => step.nonce === undefined)
        // A contract plan is all-or-nothing: dropping e.g. the governor would leave a half-built DAO.
        && candidate.steps.every((step) => step.kind !== 'contract_deploy' && step.kind !== 'contract_setup');
      if (!reducible || failed === null) return toOriginalNumbering(outcome, kept);

      const report = hostOnly.steps.at(-1)?.report;
      const simulatedStep = report?.steps?.[failed - 1];
      const step = candidate.steps[failed - 1];
      const removed: DroppedStep = {
        stepIndex: kept[failed - 1] ?? failed,
        kind: step?.kind ?? 'unknown',
        reasonCode: itemDenied && outcome.status === 'pre_policy_denied' ? outcome.reasonCode
          : typeof simulatedStep?.reasonCode === 'string' ? safeReasonCode(simulatedStep.reasonCode) : 'step_failed',
        to: step?.to ?? '',
        value: step?.value ?? '0',
        data: step?.data ?? '0x',
        simulated: simulatedStep
          ? { status: String(simulatedStep.status), gasUsed: String(simulatedStep.gasUsed), gasCost: String(simulatedStep.estimatedGasCost) }
          : null,
      };
      dropped.push(removed);
      const policy = itemDenied ? hostOnly.steps.at(-1)?.prePolicy : undefined;
      (hostOnly.droppedSteps ??= []).push({ ...removed, ...(report ? { report } : {}), ...(policy ? { policy } : {}) });
      candidate = deepFreeze({ ...candidate, steps: candidate.steps.filter((_, offset) => offset !== failed - 1) });
      kept = kept.filter((_, offset) => offset !== failed - 1);
      trace.stepDropped({ stepIndex: removed.stepIndex, reasonCode: removed.reasonCode, remainingSteps: kept.length });
      // The record of the next pass replaces this one; the failing report is kept with the dropped step.
      hostOnly.steps.length = 0;
      delete hostOnly.simulation;
    }
  }

  /** Every step's checks and simulation, strictly in order, on one private fork. */
  async #checkSteps(
    resolved: ExecutionIntent,
    context: HostContext,
    scope: RunScope,
  ): Promise<Checked | OrchestratorResult> {
    const { requestId, hostOnly, trace, internal, integrity, deny, traced } = scope;

    // Steps, strictly one after another.
    const reports: SimulationReport[] = [];
    let session: SimulationSessionPort | undefined;
    try {
      for (let stepIndex = 1; stepIndex <= resolved.steps.length; stepIndex += 1) {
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

        // b. The intent this step's report must describe: steps 1..N, every other field unchanged.
        const cumulativeIntent = deepFreeze({ ...resolved, steps: resolved.steps.slice(0, stepIndex) });
        const cumulativeHash = hashExecutionIntent(cumulativeIntent);
        step.cumulativeIntentHash = cumulativeHash;
        // Checked before simulating: a pre-policy decision about another intent is worthless.
        if (prePolicy.value.intentHash !== undefined && prePolicy.value.intentHash !== cumulativeHash) {
          return integrity(preSpan, 'pre_policy', stepIndex, 'pre_policy_hash');
        }
        preSpan.finish({ decision: 'allow' });

        // c. Simulate step N on this request's private fork (opened on first use).
        const simulateSpan = trace.stage('simulate', stepIndex);
        let report: SimulationReport;
        try {
          if (!session) {
            const openStarted = this.#now();
            session = await this.#deps.simulator.openSession(resolved);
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

        // d. The report must be about exactly the intent we asked about.
        if (report?.intentHash !== cumulativeHash) return integrity(simulateSpan, 'simulate', stepIndex, 'report_hash');

        // e. Decide on the outcome only; reason codes and notices go to post-policy untouched.
        if (report.outcome?.allSucceeded !== true) {
          const failedStep = safeCount(report.outcome?.failedStep, MAX_STEPS);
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

        // f. The active post-policy is a batch gas limit: evaluate only once all candidate steps succeed.
        // A failed pass is discarded by prepare(), so its prefix gas must not determine the surviving batch.
        if (stepIndex === resolved.steps.length) {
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
            hostOnly.fullIntentHash = hashExecutionIntent(resolved);
            step.durationMs = Math.max(0, Math.round(this.#now() - stepStarted));
            // Keep the existing result envelope; stepIndex locates the final report, not an offending item.
            return {
              status: 'post_policy_denied', requestId, stage: 'post_policy', stepIndex, reasonCode,
              ...policyMessage(postPolicy), failures: [{ stepIndex, reasonCode, ...policyMessage(postPolicy) }],
            };
          }
          postSpan.finish({ decision: 'allow' });
        }
        step.durationMs = Math.max(0, Math.round(this.#now() - stepStarted));
      }
    } finally {
      // Per-step view of the simulation, for the run's record (host only). Built on every path that simulated.
      try {
        const summary = buildSimulationSummary(reports, session?.fork);
        if (summary) hostOnly.simulation = summary;
      } catch {
        // Reports failed the integrity checks above; the record keeps the raw reports only.
      }
      // The fork is destroyed before approval: the user may take minutes, and the wallet never uses the fork.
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

    const identity = resolved.steps.map((_, offset) => offset + 1);
    return {
      status: 'checked',
      resolved,
      reports: Object.freeze([...reports]),
      plan: { originalStepCount: resolved.steps.length, keptSteps: identity, droppedSteps: [] },
    };
  }

  /** prepare(): hand the checked request to the user's wallet. Nothing is approved or signed here. */
  async #handoff(scope: RunScope, checked: Checked): Promise<OrchestratorResult> {
    const { requestId, hostOnly, trace, internal } = scope;
    const { resolved, reports, plan } = checked;
    const span = trace.stage('handoff');
    try {
      const intentHash = hashExecutionIntent(resolved);
      hostOnly.fullIntentHash = intentHash;
      const simulatedBlock = reports[0]?.chain?.blockNumber;
      if (typeof simulatedBlock !== 'string' || !/^(0|[1-9][0-9]*)$/.test(simulatedBlock)) {
        return internal(span, 'handoff', null, new Error('simulation report has no fork block'));
      }
      const handoff = deepFreeze({
        intentHash,
        chainId: resolved.chainId,
        simulatedBlock,
        account: resolved.account,
        transactionRequests: intentToTransactionRequests(resolved),
        plan,
      });
      const digest = buildSimulationDigest(reports);
      if (!digest) return internal(span, 'handoff', null, new Error('no simulation reports'));
      // The model talks about the proposal it made: number the digest's steps as the proposal did.
      const simulation = {
        ...digest,
        steps: digest.steps.map((step) => ({ ...step, stepIndex: plan.keptSteps[step.stepIndex - 1] ?? step.stepIndex })),
      };
      hostOnly.handoff = handoff;
      span.finish({ decision: 'allow' });
      return {
        status: 'awaiting_signature',
        requestId,
        stage: 'handoff',
        ticketId: hostOnly.runId,
        stepCount: handoff.transactionRequests.length,
        droppedSteps: plan.droppedSteps.map(({ stepIndex, reasonCode }) => ({ stepIndex, reasonCode })),
        simulation,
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

/** A result from a reduced request, with its step numbers mapped back to the proposal's (`kept[i]` = original of i+1). */
function toOriginalNumbering(result: OrchestratorResult, kept: readonly number[]): OrchestratorResult {
  const original = (index: number | null): number | null => (index === null ? null : kept[index - 1] ?? index);
  if (!('stepIndex' in result) || result.stepIndex === null) return result;
  const stepIndex = original(result.stepIndex) as number;
  if (result.status === 'simulation_failed') return { ...result, stepIndex, failedStep: original(result.failedStep) };
  if (result.status === 'post_policy_denied') {
    return {
      ...result,
      stepIndex,
      failures: result.failures.map((failure) => ({ ...failure, stepIndex: original(failure.stepIndex) as number })),
    };
  }
  return { ...result, stepIndex } as OrchestratorResult;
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
