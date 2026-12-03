import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../logger/logger.js';
import { SOURCES, type VaultRepository } from '../repositories/vault/index.js';
import { FirewallError } from './errors.js';
import { ensureInjectionModel } from './modelProvisioner.js';
import { GuardrailResponse, HealthResult } from './protocol.js';
import { PythonWorker } from './pythonWorker.js';
import type { FirewallHealth, FirewallInput, FirewallResult, FirewallStageEvent } from './types.js';
import { registerVaultBridge } from './vaultBridge.js';
import { firewallDebug, focusedConsoleEnabled } from '../logger/debug-console.js';

const InputSchema = z.object({
  userId: z.string().trim().min(1),
  sessionId: z.string().trim().min(1),
  walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  prompt: z.string(),
  source: z.enum(SOURCES).default('USER'),
  promptId: z.string().trim().min(1).optional(),
});

const ClearResult = z.object({ cleared: z.literal(true) });

const PY_LOG_LEVEL: Record<AppConfig['log']['level'], string> = {
  trace: 'DEBUG',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  fatal: 'ERROR',
};

/** Minimal OS environment the interpreter needs; everything else is explicit. */
const INHERITED_ENV = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ',
  // Network settings for the one-time model download.
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'CONSOLE_LOG_MODE',
];

export interface InputFirewallDeps {
  readonly config: AppConfig['firewall'];
  readonly logLevel: AppConfig['log']['level'];
  readonly vault: VaultRepository;
  readonly logger: Logger;
  /** Trusted, user-scoped phonebook lookup. Only names cross the worker boundary. */
  readonly getContactNames?: (userId: string) => readonly string[];
}

/**
 * Public entry point for the input firewall. Runs the four-stage Python
 * pipeline in a supervised worker; Stage-4 mappings are written by the core
 * vault repository through the bridge.
 */
export class InputFirewall {
  readonly #config: AppConfig['firewall'];
  readonly #logger: Logger;
  readonly #rootLogger: Logger;
  readonly #worker: PythonWorker;
  readonly #env: Readonly<Record<string, string>>;
  readonly #getContactNames: (userId: string) => readonly string[];
  readonly #vault: VaultRepository;
  /** The Python pipeline accepts one active request; serialize here. */
  #queue: Promise<unknown> = Promise.resolve();
  #starting: Promise<unknown> | null = null;
  #modelChecked = false;

  constructor(deps: InputFirewallDeps) {
    this.#config = deps.config;
    this.#rootLogger = deps.logger;
    this.#logger = deps.logger.child({ module: 'firewall.service' });
    this.#getContactNames = deps.getContactNames ?? (() => []);
    this.#vault = deps.vault;
    this.#env = buildWorkerEnv(deps.config, deps.logLevel);
    this.#worker = new PythonWorker(
      {
        pythonBin: deps.config.pythonBin,
        module: deps.config.workerModule,
        cwd: deps.config.projectDir,
        env: process.env.HF_TOKEN
          ? { ...this.#env, HF_TOKEN: process.env.HF_TOKEN }
          : this.#env,
        startupTimeoutMs: deps.config.startupTimeoutMs,
        shutdownTimeoutMs: deps.config.shutdownTimeoutMs,
        maxMessageBytes: deps.config.maxMessageBytes,
      },
      deps.logger,
    );
    registerVaultBridge(this.#worker, deps.vault, deps.logger);
  }

  /** Start the worker (idempotent). Throws FirewallStartupError naming the failed component. */
  async start(): Promise<FirewallHealth> {
    await this.#ensureStarted();
    return this.health();
  }

  /**
   * Run one input through all four stages. BLOCK/SUSPICIOUS are normal results;
   * infrastructure failures (worker crash, timeout, protocol) throw FirewallError.
   */
  run(input: FirewallInput, onStage?: (event: FirewallStageEvent) => void,
    options?: { seedReviewApproved?: boolean }): Promise<FirewallResult> {
    const parsed = InputSchema.safeParse(input);
    if (!parsed.success) {
      return Promise.reject(new FirewallError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join('; ')));
    }
    const request = { ...parsed.data, promptId: parsed.data.promptId ?? randomUUID() };
    return this.#enqueue(() => this.#run(request, onStage, options));
  }

  /** Drop Stage-2 cross-turn secret history for a user (and optionally one session). */
  clearContext(userId: string, sessionId?: string): Promise<void> {
    return this.#enqueue(async () => {
      await this.#ensureStarted();
      await this.#worker.call(
        'firewall.clear_context',
        { user_id: userId, session_id: sessionId ?? null },
        ClearResult,
        this.#config.requestTimeoutMs,
      );
      this.#logger.info({ sessionScoped: sessionId !== undefined }, 'firewall context cleared');
    });
  }

  async health(): Promise<FirewallHealth> {
    if (this.#worker.state !== 'ready') {
      return { worker: this.#worker.state, components: this.#worker.readyInfo?.components ?? {} };
    }
    const result = await this.#worker.call('worker.health', {}, HealthResult, this.#config.requestTimeoutMs);
    return { worker: this.#worker.state, components: result.components };
  }

  async close(): Promise<void> {
    await this.#queue.catch(() => undefined);
    await this.#worker.stop();
  }

  // ---------------------------------------------------------------- internals

  async #run(request: z.infer<typeof InputSchema> & { promptId: string },
    onStage?: (event: FirewallStageEvent) => void, options?: { seedReviewApproved?: boolean }): Promise<FirewallResult> {
    const log = this.#logger.child({ promptId: request.promptId });
    const started = performance.now();
    firewallDebug('request', request.promptId, { source: request.source, sessionId: request.sessionId, promptBytes: Buffer.byteLength(request.prompt) });
    const contactNames = this.#getContactNames(request.userId);
    // Full firewall input (raw, before any masking). NOTE: this can contain secrets the firewall is
    // about to block (private keys, seed phrases), so these log lines are sensitive.
    log.info({
      firewallInput: {
        source: request.source,
        userId: request.userId,
        sessionId: request.sessionId,
        walletAddress: request.walletAddress ?? null,
        seedReviewApproved: options?.seedReviewApproved === true,
        contactNames,
        promptBytes: Buffer.byteLength(request.prompt),
        // Deliberately not named `prompt`: the logger's redact list hides every `*.prompt` field.
        inputText: request.prompt,
      },
    }, 'firewall run started');

    await this.#ensureStarted();
    log.debug('dispatching to python pipeline');
    let response: GuardrailResponse;
    try {
      response = await this.#worker.call(
        'firewall.process',
        {
          prompt_id: request.promptId,
          session_id: request.sessionId,
          prompt: request.prompt,
          source: request.source,
          user_id: request.userId,
          wallet_address: request.walletAddress ?? null,
          seed_review_approved: options?.seedReviewApproved === true,
          contact_names: contactNames,
        },
        GuardrailResponse,
        this.#config.requestTimeoutMs,
        (event) => {
          firewallDebug(event.stage, request.promptId, { status: event.status, ...event.summary });
          onStage?.(event);
        },
      );
    } catch (error) {
      firewallDebug('failed', request.promptId, { code: error instanceof FirewallError ? error.code : 'FIREWALL_FAILED' });
      log.error({ err: error, durationMs: Math.round(performance.now() - started) }, 'firewall run failed');
      throw error;
    }

    const result = toResult(response, Math.round(performance.now() - started));
    if (focusedConsoleEnabled()) {
      let mappings: unknown[] = [];
      let mappingError: string | undefined;
      if (!result.blocked && result.placeholders.length) {
        try {
          mappings = this.#vault.findMappingsByName({ userId: request.userId, sessionId: request.sessionId, source: request.source },
            result.placeholders.map((item) => item.placeholder)).map((row) => ({ placeholder: row.placeholder_name, category: row.tag, value: row.placeholder_value }));
        } catch { mappingError = 'Mapping values could not be read'; }
      }
      firewallDebug('result', request.promptId, { source: result.source, verdict: result.verdict, risk: result.risk,
        reason: result.reasonCode, blockingStage: result.blockingStage, injectionScore: result.injectionScore,
        flags: result.flags, sanitizedPrompt: result.sanitizedPrompt, placeholderCount: result.placeholders.length,
        mappings, mappingError, durationMs: result.durationMs });
    }
    const summary = {
      firewallOutput: result,
      placeholderCount: result.placeholders.length,
      placeholderTypes: [...new Set(result.placeholders.map((item) => item.tag))].sort(),
    };
    if (result.blocked) log.warn(summary, 'firewall run blocked');
    else if (result.requiresReview) log.warn(summary, 'firewall run passed with review required');
    else log.info(summary, 'firewall run allowed');
    if (result.flags.includes('audit_unavailable')) log.error('python audit log unavailable for this run');
    return result;
  }

  async #ensureStarted(): Promise<void> {
    const state = this.#worker.state;
    if (state === 'ready') return;
    if (state === 'crashed' || state === 'stopped') {
      this.#logger.warn({ previousState: state }, 'worker not running; starting a new worker');
    }
    this.#starting ??= this.#provisionModel()
      .then(() => this.#worker.start())
      .then((ready) => { firewallDebug('worker ready', undefined, { components: ready.components }); })
      .catch((error: unknown) => {
        firewallDebug('worker startup failed', undefined, { code: error instanceof FirewallError ? error.code : 'FIREWALL_STARTUP_FAILED' });
        throw error;
      })
      .finally(() => {
        this.#starting = null;
      });
    await this.#starting;
  }

  /** Download the injection model on first start if it is missing (once per process). */
  async #provisionModel(): Promise<void> {
    if (this.#modelChecked) return;
    await ensureInjectionModel(
      {
        pythonBin: this.#config.pythonBin,
        cwd: this.#config.projectDir,
        env: this.#env,
        model: this.#config.model,
      },
      this.#rootLogger,
    );
    this.#modelChecked = true;
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#queue.catch(() => undefined).then(task);
    this.#queue = next;
    return next;
  }
}

function buildWorkerEnv(config: AppConfig['firewall'], logLevel: AppConfig['log']['level']): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, config.passthroughEnv, {
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    INPUT_GUARDRAILS_WORKER_VAULT_RPC_TIMEOUT_SECONDS: String(Math.max(1, Math.ceil(config.vaultRpcTimeoutMs / 1000))),
    INPUT_GUARDRAILS_WORKER_MAX_MESSAGE_BYTES: String(config.maxMessageBytes),
    INPUT_GUARDRAILS_WORKER_PRELOAD_MODEL: String(config.preloadModel),
    INPUT_GUARDRAILS_WORKER_LOG_LEVEL: PY_LOG_LEVEL[logLevel],
  });
  return env;
}

function toResult(r: GuardrailResponse, durationMs: number): FirewallResult {
  return {
    traceId: r.trace_id,
    promptId: r.prompt_id,
    sessionId: r.session_id,
    userId: r.user_id,
    source: r.source,
    status: r.status,
    verdict: r.verdict,
    blocked: r.blocked,
    requiresReview: r.requires_review,
    seedWordCount: r.seed_word_count,
    risk: r.risk,
    flags: r.flags,
    reasonCode: r.reason_code,
    blockReason: r.block_reason ?? null,
    blockingStage: r.blocking_stage ?? null,
    injectionScore: r.injection_score ?? null,
    sanitizedPrompt: r.blocked ? null : (r.sanitized_prompt ?? null),
    placeholders: r.blocked ? [] : (r.placeholders ?? []),
    durationMs,
  };
}
