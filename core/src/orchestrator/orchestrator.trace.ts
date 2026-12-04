import type { Logger } from '../logger/logger.js';
import type { ChatTraceDetails } from '../chat/chat-trace.js';
import type { SimulationReport } from '../simulator/index.js';
import { toJsonString } from '../repositories/orchestrator-runs/run-json.js';
import type { HostOnlyRecord, OrchestratorResult, OrchestratorStage } from './orchestrator.result.js';

export type TraceDecision = 'allow' | 'deny' | 'error';

export interface StageOutcome {
  readonly decision: TraceDecision;
  readonly reasonCode?: string;
  readonly errorCode?: string;
  readonly status?: string;
  readonly error?: unknown;
  readonly originalErrorCode?: string;
}

/** One stage in progress. `finish` is idempotent: only the first call is logged. */
export interface StageSpan {
  finish(outcome: StageOutcome): number;
}

/**
 * Structured trace of one orchestrator run, written through the shared logger. Every line carries `runId` and
 * `requestId`, so one run can be followed end to end:
 *
 *   run started → [stage started → stage finished]… → simulation session opened/closed → run finished
 *
 * Only ids, step indexes, stages, decisions, codes, counts, durations and the local fork's pid/port are logged:
 * never addresses, amounts, calldata, reference values, report contents or error messages.
 */
export class RunTracer {
  readonly #log: Logger | undefined;
  readonly #now: () => number;
  readonly #ids: { readonly runId: string; readonly requestId: string };
  readonly #emit: ((event: ChatTraceDetails) => void) | undefined;

  constructor(log: Logger | undefined, now: () => number, runId: string, requestId: string,
    emit?: (event: ChatTraceDetails) => void) {
    this.#log = log;
    this.#now = now;
    this.#ids = { runId, requestId };
    this.#emit = emit;
  }

  get ids(): { readonly runId: string; readonly requestId: string } {
    return this.#ids;
  }

  runStarted(): void {
    this.#log?.info(this.#ids, 'run started');
    this.#emit?.({ kind: 'orchestrator', label: 'Transaction checks started', status: 'running', input: `Request ${this.#ids.requestId}` });
  }

  runFinished(fields: {
    readonly status: string;
    readonly stage: OrchestratorStage;
    readonly stepIndex: number | null;
    readonly durationMs: number;
  }): void {
    const { stepIndex, ...rest } = fields;
    this.#log?.info({ ...this.#ids, ...rest, ...(stepIndex === null ? {} : { stepIndex }) }, 'run finished');
    this.#emit?.({ kind: 'orchestrator', label: 'Transaction checks finished',
      status: fields.status === 'awaiting_signature' ? 'success' : 'failed', output: `Status: ${fields.status}; stage: ${fields.stage}`,
      ...(stepIndex === null ? {} : { stepIndex }) });
  }

  /** The exact result returned to the LLM. Safe by construction: statuses, codes, step indexes and counts only. */
  runOutput(result: OrchestratorResult): void {
    this.#log?.info({ ...this.#ids, result }, 'run output (llm)');
  }

  /**
   * The host-only record: real addresses, amounts, reports, decisions. Only when explicitly enabled (development).
   * Serialized like the orchestrator_runs table: bigints as strings, errors reduced to name/code/stage.
   */
  runRawOutput(hostOnly: HostOnlyRecord): void {
    if (!this.#log) return;
    try {
      this.#log.warn({ ...this.#ids, raw: JSON.parse(toJsonString(hostOnly)) as unknown }, 'run output (raw, private)');
    } catch {
      this.#log.warn({ ...this.#ids, errorCode: 'raw_output_unserializable' }, 'run output (raw, private)');
    }
  }

  stage(stage: OrchestratorStage, stepIndex: number | null = null): StageSpan {
    const where = { ...this.#ids, stage, ...(stepIndex === null ? {} : { stepIndex }) };
    const started = this.#now();
    let finished = false;
    this.#log?.debug(where, 'stage started');
    const label = `${stage.replaceAll('_', ' ')}${stepIndex === null ? '' : ` · transaction ${stepIndex}`}`;
    this.#emit?.({ kind: 'orchestrator_stage', label, status: 'running', ...(stepIndex === null ? {} : { stepIndex }) });
    return {
      finish: (outcome) => {
        const durationMs = Math.max(0, Math.round(this.#now() - started));
        if (finished) return durationMs;
        finished = true;
        const { error, ...restOutcome } = outcome;
        let errorFields: { errorName?: string; errorCode?: string } = {};
        if (error !== undefined && error !== null) {
          if (error instanceof Error) {
            errorFields = {
              errorName: error.name || 'Error',
              ...('code' in error && typeof (error as { code?: unknown }).code === 'string'
                ? { errorCode: (error as { code: string }).code }
                : {}),
            };
          } else if (typeof error === 'object') {
            const errObj = error as Record<string, unknown>;
            errorFields = {
              errorName: typeof errObj.name === 'string' ? errObj.name : 'Object',
              ...(typeof errObj.code === 'string' ? { errorCode: errObj.code } : {}),
            };
          } else {
            errorFields = {
              errorName: typeof error,
            };
          }
        }
        const line = { ...where, ...restOutcome, ...errorFields, durationMs };
        if (outcome.decision === 'error') this.#log?.warn(line, 'stage finished');
        else this.#log?.info(line, 'stage finished');
        this.#emit?.({ kind: 'orchestrator_stage', label, status: outcome.decision === 'allow' ? 'success' : 'failed',
          output: `${outcome.decision}${outcome.reasonCode ? `; reason: ${outcome.reasonCode}` : ''}${outcome.errorCode ? `; error: ${outcome.errorCode}` : ''}${outcome.status ? `; status: ${outcome.status}` : ''}`,
          ...(stepIndex === null ? {} : { stepIndex }) });
        if (stage === 'simulate' && stepIndex !== null && outcome.decision === 'allow') {
          this.#emit?.({ kind: 'integrity', label: `Transaction ${stepIndex} intent matched simulation`, status: 'success', stepIndex });
        }
        return durationMs;
      },
    };
  }

  sessionOpened(fields: { readonly stepIndex: number; readonly forkPid?: number; readonly forkPort?: number; readonly durationMs: number }): void {
    this.#log?.info({ ...this.#ids, stage: 'simulate', ...fields }, 'simulation session opened');
    this.#emit?.({ kind: 'simulation', label: 'Simulator fork opened', status: 'success',
      stepIndex: fields.stepIndex, output: JSON.stringify({ startupMs: fields.durationMs }) });
  }

  /** Report only validated simulator facts that are safe for the owner-visible trace. */
  simulationStep(report: SimulationReport, stepIndex: number): void {
    const step = report.steps[stepIndex - 1];
    if (!step) return;
    this.#emit?.({ kind: 'simulation', label: `Transaction ${stepIndex} · ${step.kind.replaceAll('_', ' ')}`,
      status: step.status === 'success' && report.outcome.allSucceeded ? 'success' : 'failed', stepIndex,
      output: JSON.stringify({ status: step.status, reasonCode: step.reasonCode, gasUsed: step.gasUsed,
        durationMs: report.durationMs, stateRestored: report.checks.stateRestored,
        balanceChangesExplained: report.checks.balanceChangesExplained, notices: report.notices,
        ...(report.intentChecks ? { intentChecks: { passed: report.intentChecks.filter((check) => check.passed).length,
          total: report.intentChecks.length } } : {}),
      }),
    });
  }

  /** prepare(): a step failed in simulation and was removed; the remaining steps are checked again. */
  stepDropped(fields: { readonly stepIndex: number; readonly reasonCode: string; readonly remainingSteps: number }): void {
    this.#log?.info({ ...this.#ids, stage: 'simulate', ...fields }, 'step dropped');
    this.#emit?.({ kind: 'simulation', label: `Transaction ${fields.stepIndex} excluded after simulation`, status: 'failed',
      stepIndex: fields.stepIndex, output: fields.reasonCode });
  }

  sessionClosed(fields: { readonly durationMs: number; readonly decision: TraceDecision }): void {
    const line = { ...this.#ids, stage: 'simulate', ...fields };
    if (fields.decision === 'error') this.#log?.warn(line, 'simulation session closed');
    else this.#log?.info(line, 'simulation session closed');
    this.#emit?.({ kind: 'simulation', label: 'Simulator fork closed',
      status: fields.decision === 'allow' ? 'success' : 'failed', output: JSON.stringify({
        decision: fields.decision, shutdownMs: fields.durationMs,
      }) });
  }
}
