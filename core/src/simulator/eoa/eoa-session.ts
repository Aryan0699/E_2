import { randomUUID } from 'node:crypto';

import { hashExecutionIntent, type ExecutionIntent, type IntentHash } from '../../domain/execution-intent.js';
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
  readonly checkpoint?: {
    snapshot(): Promise<`0x${string}`>;
    revert(id: `0x${string}`): Promise<void>;
  };
  readonly stateReader: EoaSimulationStateReader;
  readonly executor: EoaSessionStepExecutor;
  readonly chainClient: EoaSimulationChainClient;
  /** Deployed-contract checks, run after the LAST step of an intent that deploys (see intent-probes.ts). */
  readonly intentProbe?: (intent: ExecutionIntent) => Promise<readonly IntentCheck[] | undefined>;
}

export interface EoaSessionOptions {
  readonly simulationIdFactory?: () => string;
  readonly sessionId?: string;
  readonly now?: () => number;
}

type SessionState = 'open' | 'stopped' | 'broken' | 'closed';

/**
 * Step-by-step EOA simulation on a fork that belongs to this session alone.
 *
 * Each report binds to the full intent and records the completed prefix. Selective runs
 * roll back excluded steps after capturing their facts, before the next step starts.
 */
export class EoaSimulationSession {
  #intent: ExecutionIntent;
  #intentHash: IntentHash;
  readonly #sessionId: string;
  readonly #dependencies: EoaSessionDependencies;
  readonly #initial: ObservedAccountState;
  readonly #baseFeePerGas: bigint;
  readonly #simulationIdFactory: () => string;
  readonly #now: () => number;
  readonly #results: EoaStepExecution[] = [];
  readonly #checkpoints: `0x${string}`[] = [];
  readonly #rolledBackSteps = new Set<number>();
  #state: SessionState = 'open';
  #running = false;

  private constructor(
    intent: ExecutionIntent,
    dependencies: EoaSessionDependencies,
    initial: ObservedAccountState,
    baseFeePerGas: bigint,
    rootCheckpoint: `0x${string}` | undefined,
    options: EoaSessionOptions,
  ) {
    this.#intent = intent;
    this.#intentHash = hashExecutionIntent(intent);
    this.#sessionId = options.sessionId ?? `sess-${randomUUID()}`;
    this.#dependencies = dependencies;
    this.#initial = initial;
    this.#baseFeePerGas = baseFeePerGas;
    if (rootCheckpoint !== undefined) this.#checkpoints[0] = rootCheckpoint;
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
    const rootCheckpoint = await dependencies.checkpoint?.snapshot();
    return new EoaSimulationSession(intent, dependencies, initial, baseFeePerGas, rootCheckpoint, options);
  }

  get stepCount(): number {
    return this.#intent.steps.length;
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  /** Marks the session unusable; the owner calls this when it destroys the fork. */
  markClosed(): void {
    this.#state = 'closed';
  }

  async runStep(stepIndex: number, rollbackFailure = false, retain?: (report: SimulationReport) => boolean): Promise<SimulationReport> {
    this.#assertCanRun(stepIndex);
    this.#running = true;
    const started = this.#now();
    try {
      const checkpoint = rollbackFailure ? this.#dependencies.checkpoint : undefined;
      const snapshot = await checkpoint?.snapshot();
      const result = await this.#dependencies.executor.executeStep(this.#intent, stepIndex);
      if (result.index !== stepIndex || result.kind !== this.#intent.steps[stepIndex - 1]?.kind) {
        throw new SimulatorError('REPORT_INVALID', 'report', 'The executed step does not match the request.');
      }
      this.#results.push(result);

      const failed = result.status !== 'success';
      const paddedSteps: EoaStepExecution[] = [...this.#results];
      if (failed && !snapshot) {
        for (let nextIndex = stepIndex + 1; nextIndex <= this.#intent.steps.length; nextIndex += 1) {
          const nextStep = this.#intent.steps[nextIndex - 1]!;
          paddedSteps.push({ index: nextIndex, kind: nextStep.kind, status: 'not_run', reasonCode: null, durationMs: 0 });
        }
      }
      const intent = failed && !snapshot ? this.#intent : cutIntent(this.#intent, stepIndex);
      const execution = { steps: paddedSteps };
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
        sessionId: this.#sessionId,
        intent,
        intentHash: this.#intentHash,
        baseFeePerGas: this.#baseFeePerGas,
        before,
        after,
        execution,
        rolledBackSteps: this.#rolledBackSteps,
        stateRestored: true,
        durationMs: Math.max(0, Math.round(this.#now() - started)),
        ...(intentChecks ? { intentChecks } : {}),
      });
      if (snapshot && checkpoint && (failed || retain?.(report) === false)) {
        await checkpoint.revert(snapshot);
        this.#rolledBackSteps.add(stepIndex);
      } else if (failed && this.#state === 'open') {
        this.#state = 'stopped';
      } else if (!failed && !snapshot && this.#dependencies.checkpoint) {
        this.#checkpoints[stepIndex] = await this.#dependencies.checkpoint.snapshot();
      }
      return report;
    } catch (error) {
      // The fork may hold a half-run step; nothing more can be trusted on it.
      if (this.#state === 'open' || this.#state === 'stopped') this.#state = 'broken';
      throw error;
    } finally {
      this.#running = false;
    }
  }

  /**
   * Restores the fork to `prefixLength` committed steps, invalidates descendant checkpoints,
   * recreates the consumed checkpoint at `prefixLength`, and rebinds the session to `nextIntent`.
   * When `prefixLength === nextIntent.steps.length`, returns the rebuilt report for the final prefix.
   */
  async rewindTo(prefixLength: number, nextIntent: ExecutionIntent): Promise<SimulationReport | void> {
    if (this.#running) {
      throw new SimulatorError('SESSION_INVALID', 'validation', 'A step is already running in this session.');
    }
    if (this.#state === 'closed') {
      throw new SimulatorError('SESSION_INVALID', 'validation', 'The simulation session is closed.');
    }
    if (this.#state === 'broken') {
      throw new SimulatorError('SESSION_INVALID', 'validation', 'The simulation session failed and cannot continue.');
    }
    if (!Number.isInteger(prefixLength) || prefixLength < 0 || prefixLength > this.#results.length) {
      throw new SimulatorError('SESSION_INVALID', 'validation', 'Invalid prefix length for session rewind.');
    }
    const parsedNext = parseIntentForSimulation(nextIntent);
    if (
      parsedNext.requestId !== this.#intent.requestId
      || parsedNext.chainId !== this.#intent.chainId
      || parsedNext.account.type !== this.#intent.account.type
      || parsedNext.account.address.toLowerCase() !== this.#intent.account.address.toLowerCase()
      || prefixLength > parsedNext.steps.length
    ) {
      throw new SimulatorError('INVALID_INTENT', 'validation', 'The revised intent does not match the open simulation session.');
    }
    const checkpoint = this.#dependencies.checkpoint;
    const targetSnapshot = this.#checkpoints[prefixLength];
    if (!checkpoint || !targetSnapshot) {
      this.#state = 'broken';
      throw new SimulatorError('RESTORE_FAILED', 'restore', 'No valid checkpoint exists for the requested prefix.');
    }

    this.#running = true;
    const started = this.#now();
    try {
      await checkpoint.revert(targetSnapshot);
      this.#checkpoints.length = prefixLength;
      this.#checkpoints[prefixLength] = await checkpoint.snapshot();
      this.#results.length = prefixLength;
      for (const idx of this.#rolledBackSteps) {
        if (idx > prefixLength) this.#rolledBackSteps.delete(idx);
      }
      this.#intent = parsedNext;
      this.#intentHash = hashExecutionIntent(parsedNext);
      this.#state = 'open';

      if (prefixLength === parsedNext.steps.length && prefixLength > 0) {
        const execution = { steps: [...this.#results] };
        const extraTokens = discoverUnnamedTokens(parsedNext, execution);
        const tokenOptions = extraTokens.length === 0 ? {} : { extraTokens };
        const before = await this.#dependencies.stateReader.read(parsedNext, {
          blockNumber: this.#initial.blockNumber,
          stage: 'before_state',
          ...tokenOptions,
        });
        const after = await this.#dependencies.stateReader.read(parsedNext, {
          stage: 'after_state',
          ...tokenOptions,
        });
        const intentChecks = await this.#dependencies.intentProbe?.(parsedNext);
        return buildEoaSimulationReport({
          simulationId: this.#simulationIdFactory(),
          sessionId: this.#sessionId,
          intent: parsedNext,
          intentHash: this.#intentHash,
          baseFeePerGas: this.#baseFeePerGas,
          before,
          after,
          execution,
          rolledBackSteps: this.#rolledBackSteps,
          stateRestored: true,
          durationMs: Math.max(0, Math.round(this.#now() - started)),
          ...(intentChecks ? { intentChecks } : {}),
        });
      }
      return undefined;
    } catch (error) {
      this.#state = 'broken';
      if (error instanceof SimulatorError) throw error;
      throw new SimulatorError('RESTORE_FAILED', 'restore', 'Could not restore the simulation checkpoint.', { cause: error });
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
