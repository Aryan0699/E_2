import type { Logger } from '../logger/logger.js';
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
import type {
  GrantedApproval,
  HostContext,
  OrchestratorDependencies,
  SimulationSessionPort,
  UnresolvedExecutionIntent,
} from './orchestrator.types.js';

const MAX_STEPS = 10;

type LogFields = {
  readonly stepIndex?: number | null;
  readonly stage: OrchestratorStage;
  readonly decision: 'allow' | 'deny' | 'error';
  readonly reasonCode?: string;
  readonly errorCode?: string;
  readonly durationMs?: number;
};

/**
 * Runs one request through the access layer:
 *
 *   resolve → for each step N (strictly in order): [access ∥ pre-policy] → simulate steps 1..N → integrity →
 *   post-policy → approval bound to the full intent hash → wallet.
 *
 * Every failure, deny or unexpected throw stops the run (fail closed). Simulation uses one private fork per request
 * (a session): step N runs on top of steps 1..N-1, and the fork is destroyed before approval is requested.
 */
export class Orchestrator {
  readonly #deps: OrchestratorDependencies;
  readonly #log: Logger | undefined;
  readonly #now: () => number;

  constructor(dependencies: OrchestratorDependencies) {
    this.#deps = dependencies;
    this.#log = dependencies.logger?.child({ module: 'orchestrator' });
    this.#now = dependencies.now ?? (() => performance.now());
  }

  async run(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> {
    const requestId = safeRequestId(intent?.requestId);
    const hostOnly: HostOnlyRecord = { requestId, steps: [] };
    const started = this.#now();
    let result: OrchestratorResult;
    try {
      result = await this.#run(intent, context, requestId, hostOnly);
    } catch (error) {
      // Defensive: every stage handles its own errors, so this is a bug in the orchestrator itself.
      hostOnly.error = error;
      result = { status: 'internal_error', requestId, stage: 'resolve', stepIndex: null };
    }
    this.#log?.info({
      requestId,
      status: result.status,
      stage: result.stage,
      ...('stepIndex' in result && result.stepIndex !== null ? { stepIndex: result.stepIndex } : {}),
      durationMs: this.#elapsed(started),
    }, 'orchestrator run finished');
    return { result, hostOnly };
  }

  async #run(
    intent: UnresolvedExecutionIntent,
    context: HostContext,
    requestId: string,
    hostOnly: HostOnlyRecord,
  ): Promise<OrchestratorResult> {
    const log = (fields: LogFields) => this.#log?.info({ requestId, ...fields }, 'orchestrator stage');
    const internal = (stage: OrchestratorStage, stepIndex: number | null, error: unknown): OrchestratorResult => {
      hostOnly.error = error;
      log({ stage, stepIndex, decision: 'error' });
      return { status: 'internal_error', requestId, stage, stepIndex };
    };
    const integrity = (
      stage: OrchestratorStage,
      stepIndex: number | null,
      check: IntegrityCheck,
    ): OrchestratorResult => {
      log({ stage, stepIndex, decision: 'deny', reasonCode: `integrity_${check}` });
      return { status: 'integrity_failed', requestId, stage, stepIndex, check };
    };

    // 1. Resolve references once. Everything after this works on the resolved, validated, frozen intent.
    let resolved: ExecutionIntent;
    const resolveStarted = this.#now();
    try {
      const value = await attempt(() => this.#deps.resolver.materializeExecutionIntent(intent, context));
      resolved = deepFreeze(parseExecutionIntent(value));
    } catch (error) {
      return internal('resolve', null, error);
    }
    hostOnly.resolvedIntent = resolved;
    if (resolved.requestId !== intent.requestId) return integrity('resolve', null, 'request_id');
    if (typeof intent.chainId === 'number' && resolved.chainId !== intent.chainId) {
      return integrity('resolve', null, 'chain_id');
    }
    log({ stage: 'resolve', decision: 'allow', durationMs: this.#elapsed(resolveStarted) });

    // 2. Steps, strictly one after another.
    const reports: SimulationReport[] = [];
    let session: SimulationSessionPort | undefined;
    try {
      for (let stepIndex = 1; stepIndex <= resolved.steps.length; stepIndex += 1) {
        const step: HostStepRecord = { stepIndex };
        hostOnly.steps.push(step);
        const stepStarted = this.#now();
        const input = { stepIndex, resolvedIntent: resolved };

        // a. Access and pre-policy for this step, concurrently. Both must finish; either deny or throw stops.
        const [access, prePolicy] = await Promise.allSettled([
          attempt(() => this.#deps.accessLayer.checkStep(input, context)),
          attempt(() => this.#deps.policyEngine.evaluatePreSimulation(input, context)),
        ]);
        if (access.status === 'rejected') return internal('access', stepIndex, access.reason);
        if (prePolicy.status === 'rejected') return internal('pre_policy', stepIndex, prePolicy.reason);
        step.access = access.value;
        step.prePolicy = prePolicy.value;
        if (access.value?.allowed !== true) {
          const reasonCode = safeReasonCode((access.value as { reasonCode?: unknown } | undefined)?.reasonCode);
          log({ stage: 'access', stepIndex, decision: 'deny', reasonCode });
          return { status: 'access_denied', requestId, stage: 'access', stepIndex, reasonCode };
        }
        if (prePolicy.value?.allowed !== true) {
          const reasonCode = safeReasonCode((prePolicy.value as { reasonCode?: unknown } | undefined)?.reasonCode);
          log({ stage: 'pre_policy', stepIndex, decision: 'deny', reasonCode });
          return { status: 'pre_policy_denied', requestId, stage: 'pre_policy', stepIndex, reasonCode };
        }

        // b. The intent this step's report must describe: steps 1..N, every other field unchanged.
        const cumulativeIntent = deepFreeze({ ...resolved, steps: resolved.steps.slice(0, stepIndex) });
        const cumulativeHash = hashExecutionIntent(cumulativeIntent);
        step.cumulativeIntentHash = cumulativeHash;
        // Checked before simulating: a pre-policy decision about another intent is worthless.
        if (prePolicy.value.intentHash !== undefined && prePolicy.value.intentHash !== cumulativeHash) {
          return integrity('pre_policy', stepIndex, 'pre_policy_hash');
        }

        // c. Simulate step N on this request's private fork (opened on first use).
        let report: SimulationReport;
        try {
          if (!session) {
            session = await this.#deps.simulator.openSession(resolved);
            if (session.stepCount !== resolved.steps.length) {
              return internal('simulate', stepIndex, new Error('session step count mismatch'));
            }
          }
          report = deepFreeze(await session.runStep(stepIndex));
        } catch (error) {
          if (!(error instanceof SimulatorError)) return internal('simulate', stepIndex, error);
          hostOnly.error = error;
          const errorCode = SIMULATOR_ERROR_CODES.includes(error.code) ? error.code : 'INTERNAL_ERROR';
          log({ stage: 'simulate', stepIndex, decision: 'error', errorCode });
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
        if (report?.intentHash !== cumulativeHash) return integrity('simulate', stepIndex, 'report_hash');

        // e. Decide on the outcome only; reason codes and notices go to post-policy untouched.
        if (report.outcome?.allSucceeded !== true) {
          const failedStep = safeCount(report.outcome?.failedStep, MAX_STEPS);
          log({ stage: 'simulate', stepIndex, decision: 'deny', reasonCode: 'step_failed' });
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
        log({ stage: 'simulate', stepIndex, decision: 'allow' });

        // f. Post-policy on the facts.
        let postPolicy;
        try {
          postPolicy = await attempt(() => this.#deps.policyEngine.evaluatePostSimulation(
            { stepIndex, resolvedIntent: resolved, cumulativeIntent, report },
            context,
          ));
        } catch (error) {
          return internal('post_policy', stepIndex, error);
        }
        step.postPolicy = postPolicy;
        if (postPolicy?.allowed !== true) {
          const reasonCode = safeReasonCode((postPolicy as { reasonCode?: unknown } | undefined)?.reasonCode);
          log({ stage: 'post_policy', stepIndex, decision: 'deny', reasonCode });
          return { status: 'post_policy_denied', requestId, stage: 'post_policy', stepIndex, reasonCode };
        }
        step.durationMs = this.#elapsed(stepStarted);
        log({ stage: 'post_policy', stepIndex, decision: 'allow', durationMs: step.durationMs });
      }
    } finally {
      // The fork is destroyed before approval: the user may take minutes, and the wallet never uses the fork.
      if (session) {
        await session.close().catch(() => {
          this.#log?.warn({ requestId, stage: 'simulate', decision: 'error' }, 'simulation session close failed');
        });
      }
    }

    // 3. Approval is bound to the full intent, never to a per-step hash.
    const fullIntentHash: IntentHash = hashExecutionIntent(resolved);
    hostOnly.fullIntentHash = fullIntentHash;
    let approval;
    const approvalStarted = this.#now();
    try {
      approval = await attempt(() => this.#deps.approvalManager.requestApproval(
        { resolvedIntent: resolved, intentHash: fullIntentHash, reports: Object.freeze([...reports]) },
        context,
      ));
    } catch (error) {
      return internal('approval', null, error);
    }
    hostOnly.approval = approval;
    if (approval?.approved !== true) {
      const reasonCode = safeReasonCode((approval as { reasonCode?: unknown } | undefined)?.reasonCode);
      log({ stage: 'approval', decision: 'deny', reasonCode, durationMs: this.#elapsed(approvalStarted) });
      return { status: 'approval_rejected', requestId, stage: 'approval', reasonCode };
    }
    if (approval.intentHash !== fullIntentHash) return integrity('approval', null, 'approval_hash');
    log({ stage: 'approval', decision: 'allow', durationMs: this.#elapsed(approvalStarted) });

    // 4. Only now may the user's wallet sign and send.
    const stepCount = resolved.steps.length;
    const executeStarted = this.#now();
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
      log({ stage: 'execute', decision: 'error' });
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
      log({ stage: 'execute', decision: 'allow', durationMs: this.#elapsed(executeStarted) });
      return { status: 'execution_succeeded', requestId, stage: 'execute', executedSteps };
    }
    const failedStep = wallet?.ok === false ? safeCount(wallet.failedStep, stepCount) : null;
    const reasonCode = wallet?.ok === false ? safeReasonCode(wallet.reasonCode) : 'incomplete_execution';
    log({ stage: 'execute', decision: 'deny', reasonCode, durationMs: this.#elapsed(executeStarted) });
    return {
      status: 'execution_failed',
      requestId,
      stage: 'execute',
      stepIndex: failedStep === 0 ? null : failedStep,
      executedSteps,
      reasonCode,
    };
  }

  #elapsed(started: number): number {
    return Math.max(0, Math.round(this.#now() - started));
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
