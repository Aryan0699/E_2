import { randomUUID } from 'node:crypto';

import type { ExecutionIntent } from '../../domain/execution-intent.js';
import type { SimulationReport } from '../../domain/simulation-report.js';
import { validateRpcChain } from '../chain-fork.js';
import { buildEoaSimulationReport } from '../report-adapter.js';
import { parseIntentForSimulation } from '../request-adapter.js';
import { SimulatorError } from '../simulator.errors.js';
import type { IntentCheck } from '../intent-probes.js';
import type { ObservedAccountState } from '../state-cache.js';
import type { EoaStepExecution } from './eoa-executor.js';
import {
  discoverUnnamedTokens,
  readBaseFee,
  type EoaSimulationChainClient,
  type EoaSimulationStateReader,
} from './eoa-simulator.js';

export interface EoaSessionStepExecutor {
  executeStep(intent: ExecutionIntent, stepIndex: number): Promise<EoaStepExecution>;
}

export interface EoaSessionDependencies {
  readonly stateReader: EoaSimulationStateReader;
  readonly executor: EoaSessionStepExecutor;
  readonly chainClient: EoaSimulationChainClient;
  /** Deployed-contract checks, run after the LAST step of an intent that deploys (see intent-probes.ts). */
  readonly intentProbe?: (intent: ExecutionIntent) => Promise<readonly IntentCheck[] | undefined>;
}

export interface EoaSessionOptions {
  readonly simulationIdFactory?: () => string;
  readonly now?: () => number;
}

type SessionState = 'open' | 'stopped' | 'broken' | 'closed';

/**
 * Step-by-step EOA simulation on a fork that belongs to this session alone.
 *
 * The fork is never reverted between steps: step N runs on top of steps 1..N-1. Each report covers the intent cut
 * to its first N steps (before = the pinned start block, after = now), so it is identical in shape and hash to what
 * `simulate()` returns for that cut intent. `checks.stateRestored` is true because no other simulation can ever see
 * this fork; the owner destroys it on close.
 */
export class EoaSimulationSession {
  readonly #intent: ExecutionIntent;
  readonly #dependencies: EoaSessionDependencies;
  readonly #initial: ObservedAccountState;
  readonly #baseFeePerGas: bigint;
  readonly #simulationIdFactory: () => string;
  readonly #now: () => number;
  readonly #results: EoaStepExecution[] = [];
  #state: SessionState = 'open';
  #running = false;

  private constructor(
    intent: ExecutionIntent,
    dependencies: EoaSessionDependencies,
    initial: ObservedAccountState,
    baseFeePerGas: bigint,
    options: EoaSessionOptions,
  ) {
    this.#intent = intent;
    this.#dependencies = dependencies;
    this.#initial = initial;
    this.#baseFeePerGas = baseFeePerGas;
    this.#simulationIdFactory = options.simulationIdFactory ?? (() => `sim-${randomUUID()}`);
    this.#now = options.now ?? (() => performance.now());
  }

  /** Validates the intent and the fork's chain, and pins the starting block. Runs no transaction. */
  static async open(
    value: ExecutionIntent,
    dependencies: EoaSessionDependencies,
    options: EoaSessionOptions = {},
  ): Promise<EoaSimulationSession> {
    const intent = parseIntentForSimulation(value);
    if (intent.account.type !== 'eoa') {
      throw new SimulatorError(
        'INVALID_INTENT',
        'validation',
        'The EOA simulator requires an EOA execution account.',
      );
    }
    await validateRpcChain(dependencies.chainClient, intent.chainId);
    const initial = await dependencies.stateReader.read(intent, { stage: 'before_state' });
    const baseFeePerGas = await readBaseFee(dependencies.chainClient, initial.blockNumber);
    return new EoaSimulationSession(intent, dependencies, initial, baseFeePerGas, options);
  }

  get stepCount(): number {
    return this.#intent.steps.length;
  }

  /** Marks the session unusable; the owner calls this when it destroys the fork. */
  markClosed(): void {
    this.#state = 'closed';
  }

  async runStep(stepIndex: number): Promise<SimulationReport> {
    this.#assertCanRun(stepIndex);
    this.#running = true;
    const started = this.#now();
    try {
      const result = await this.#dependencies.executor.executeStep(this.#intent, stepIndex);
      if (result.index !== stepIndex || result.kind !== this.#intent.steps[stepIndex - 1]?.kind) {
        throw new SimulatorError('REPORT_INVALID', 'report', 'The executed step does not match the request.');
      }
      this.#results.push(result);

      const intent = cutIntent(this.#intent, stepIndex);
      const execution = { steps: [...this.#results] };
      const extraTokens = discoverUnnamedTokens(intent, execution);
      const tokenOptions = extraTokens.length === 0 ? {} : { extraTokens };
      const before = await this.#dependencies.stateReader.read(intent, {
        blockNumber: this.#initial.blockNumber,
        stage: 'before_state',
        ...tokenOptions,
      });
      const after = await this.#dependencies.stateReader.read(intent, {
        stage: 'after_state',
        ...tokenOptions,
      });

      const intentChecks = stepIndex === this.#intent.steps.length && result.status === 'success'
        ? await this.#dependencies.intentProbe?.(intent)
        : undefined;
      const report = buildEoaSimulationReport({
        simulationId: this.#simulationIdFactory(),
        intent,
        baseFeePerGas: this.#baseFeePerGas,
        before,
        after,
        execution,
        stateRestored: true,
        durationMs: Math.max(0, Math.round(this.#now() - started)),
        ...(intentChecks ? { intentChecks } : {}),
      });
      if (result.status !== 'success' && this.#state === 'open') this.#state = 'stopped';
      return report;
    } catch (error) {
      // The fork may hold a half-run step; nothing more can be trusted on it.
      if (this.#state === 'open' || this.#state === 'stopped') this.#state = 'broken';
      throw error;
    } finally {
      this.#running = false;
    }
  }

  #assertCanRun(stepIndex: number): void {
    const reason = this.#running
      ? 'A step is already running in this session.'
      : this.#state === 'closed'
        ? 'The simulation session is closed.'
        : this.#state === 'broken'
          ? 'The simulation session failed and cannot continue.'
          : this.#state === 'stopped'
            ? 'An earlier step failed; later steps cannot run.'
            : stepIndex !== this.#results.length + 1 || stepIndex > this.#intent.steps.length
              ? 'Steps must run once each, in order.'
              : undefined;
    if (reason) throw new SimulatorError('SESSION_INVALID', 'validation', reason);
  }
}

/** The intent with only its first `stepCount` steps; every other field is unchanged. */
export function cutIntent(intent: ExecutionIntent, stepCount: number): ExecutionIntent {
  return { ...intent, steps: intent.steps.slice(0, stepCount) };
}
