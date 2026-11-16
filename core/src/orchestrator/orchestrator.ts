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
  type OrchestratorResult,
  type OrchestratorRun,
  type OrchestratorStage,
} from './orchestrator.result.js';
import { RunTracer, type StageSpan } from './orchestrator.trace.js';
import { buildSimulationSummary } from './simulation-summary.js';
import type {
  GrantedApproval,
  HostContext,
  OrchestratorDependencies,
  SimulationSessionPort,
  UnresolvedExecutionIntent,
} from './orchestrator.types.js';

const MAX_STEPS = 10;


/**
 * Runs one request through the access layer:
 *
 *   resolve → pre-batch policy → for each step N (strictly in order): [access ∥ pre-policy] → simulate steps 1..N → integrity →
 *   post-policy → approval bound to the full intent hash → wallet.
 *
 * Pre-policy denials and unexpected errors stop the run. Post-policy denials are collected while later steps run.
 * Simulation uses one private fork per request
 * (a session): step N runs on top of steps 1..N-1, and the fork is destroyed before approval is requested.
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

  async run(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> {
    const requestId = safeRequestId(intent?.requestId);
    const runId = this.#newRunId();
    const hostOnly: HostOnlyRecord = { runId, requestId, steps: [] };
    const trace = new RunTracer(this.#log, this.#now, runId, requestId);
    const started = this.#now();
    trace.runStarted();
    let result: OrchestratorResult;
    try {
      result = await this.#run(intent, context, requestId, hostOnly, trace);
    } catch (error) {
      // Defensive: every stage handles its own errors, so this is a bug in the orchestrator itself.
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

  async #run(
    intent: UnresolvedExecutionIntent,
    context: HostContext,
    requestId: string,
    hostOnly: HostOnlyRecord,
    trace: RunTracer,
  ): Promise<OrchestratorResult> {
    const internal = (span: StageSpan, stage: OrchestratorStage, stepIndex: number | null, error: unknown): OrchestratorResult => {
      hostOnly.error = error;
      span.finish({ decision: 'error' });
      return { status: 'internal_error', requestId, stage, stepIndex };
    };
    const integrity = (
      span: StageSpan,
      stage: OrchestratorStage,
      stepIndex: number | null,
      check: IntegrityCheck,
    ): OrchestratorResult => {
      span.finish({ decision: 'deny', reasonCode: `integrity_${check}` });
      return { status: 'integrity_failed', requestId, stage, stepIndex, check };
    };
    const deny = (span: StageSpan, value: unknown): string => {
      const reasonCode = safeReasonCode((value as { reasonCode?: unknown } | undefined)?.reasonCode);
      span.finish({ decision: 'deny', reasonCode });
      return reasonCode;
    };
    const policyMessage = (value: unknown): { message?: string } => {
      const message = (value as { message?: unknown } | undefined)?.message;
      return typeof message === 'string' && message.length > 0 ? { message } : {};
    };
    /** Runs one dependency call in its own span; a throw finishes the span as an error and rethrows. */
    const traced = async <T>(span: StageSpan, call: () => Promise<T>): Promise<T> => {
      try {
        return await attempt(call);
      } catch (error) {
        span.finish({ decision: 'error' });
        throw error;
      }
    };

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

    // 2. Steps, strictly one after another.
    const reports: SimulationReport[] = [];
    const postPolicyFailures: Array<{ stepIndex: number; reasonCode: string; message?: string }> = [];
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
          const errorCode = SIMULATOR_ERROR_CODES.includes(error.code) ? error.code : 'INTERNAL_ERROR';
          simulateSpan.finish({ decision: 'error', errorCode });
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

        // f. Post-policy on the facts.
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

    const fullIntentHash: IntentHash = hashExecutionIntent(resolved);
    hostOnly.fullIntentHash = fullIntentHash;
    if (postPolicyFailures.length > 0) {
      const first = postPolicyFailures[0]!;
      return {
        status: 'post_policy_denied', requestId, stage: 'post_policy',
        stepIndex: first.stepIndex, reasonCode: first.reasonCode, ...policyMessage(first), failures: postPolicyFailures,
      };
    }

    // 3. Approval is bound to the full intent, never to a per-step hash.
    const approvalSpan = trace.stage('approval');
    let approval;
    try {
      approval = await attempt(() => this.#deps.approvalManager.requestApproval(
        { resolvedIntent: resolved, intentHash: fullIntentHash, reports: Object.freeze([...reports]) },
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

    // 4. Only now may the user's wallet sign and send.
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
