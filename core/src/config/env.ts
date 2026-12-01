import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** core/ package root; identical depth from src/config and dist/config. */
const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Path relative to core/ (or absolute), resolved to an absolute path. */
const absolutePath = (fallback: string) =>
  z
    .string()
    .min(1)
    .transform((value) => path.resolve(CORE_ROOT, value))
    .prefault(fallback);

const positiveInt = z.coerce.number().int().positive();
const port = positiveInt.max(65_535);
const httpUrl = z.string().url().refine(
  (value) => value.startsWith('http://') || value.startsWith('https://'),
  'must use HTTP or HTTPS',
);

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  LOG_PRETTY: z.stringbool().default(false),
  /** stderr by default: stdio MCP servers reserve stdout for protocol messages. */
  LOG_DESTINATION: z.enum(['stdout', 'stderr']).default('stderr'),

  APP_DB_PATH: absolutePath('./data/app.db'),
  APP_DB_KEYRING_SERVICE: z.string().min(1).default('wallet-agent/app-db/v1'),
  APP_DB_BUSY_TIMEOUT_MS: positiveInt.default(5_000),
  APP_DB_STATEMENT_CACHE_SIZE: positiveInt.default(256),

  VAULT_DB_PATH: absolutePath('./data/firewall_vault.db'),
  VAULT_KEYRING_SERVICE: z.string().min(1).default('input-guardrails/vault/v1'),
  VAULT_BUSY_TIMEOUT_MS: positiveInt.default(5_000),

  FIREWALL_PROJECT_DIR: absolutePath('../input_firewall'),
  FIREWALL_PYTHON_BIN: absolutePath('../input_firewall/.venv/bin/python'),
  FIREWALL_WORKER_MODULE: z
    .string()
    .regex(/^[A-Za-z_][\w.]*$/, 'must be a Python module path')
    .default('input_guardrails.worker'),
  FIREWALL_PRELOAD_MODEL: z.stringbool().default(true),
  FIREWALL_STARTUP_TIMEOUT_MS: positiveInt.default(300_000),
  FIREWALL_REQUEST_TIMEOUT_MS: positiveInt.default(150_000),
  FIREWALL_SHUTDOWN_TIMEOUT_MS: positiveInt.default(10_000),
  FIREWALL_VAULT_RPC_TIMEOUT_MS: positiveInt.default(10_000),
  FIREWALL_MAX_MESSAGE_BYTES: positiveInt.default(4 * 1024 * 1024),

  FIREWALL_AUTO_DOWNLOAD_MODEL: z.stringbool().default(true),
  FIREWALL_MODEL_DOWNLOAD_MODULE: z
    .string()
    .regex(/^[A-Za-z_][\w.]*$/, 'must be a Python module path')
    .default('input_guardrails.scripts.download_models'),
  /** Immutable Hugging Face commit SHA; unset means "latest main" (not reproducible). */
  FIREWALL_MODEL_REVISION: z
    .string()
    .regex(/^[0-9a-f]{40}$/, 'must be a 40-char commit SHA')
    .optional(),
  FIREWALL_MODEL_DOWNLOAD_TIMEOUT_MS: positiveInt.default(1_800_000),

  SIMULATOR_ENABLED: z.stringbool().default(false),
  SIMULATOR_ANVIL_BIN: z.string().min(1).default('anvil'),
  SIMULATOR_FORK_URL: httpUrl.optional(),
  SIMULATOR_CHAIN_ID: positiveInt.optional(),
  SIMULATOR_FORK_BLOCK: z.string().regex(/^(latest|0|[1-9][0-9]*)$/).default('latest'),
  SIMULATOR_HOST: z.enum(['127.0.0.1', 'localhost']).default('127.0.0.1'),
  SIMULATOR_PORT: port.default(8_545),
  SIMULATOR_STARTUP_TIMEOUT_MS: positiveInt.default(30_000),
  SIMULATOR_SHUTDOWN_TIMEOUT_MS: positiveInt.default(5_000),
  SIMULATOR_POLL_INTERVAL_MS: positiveInt.default(100),
  SIMULATOR_RPC_TIMEOUT_MS: positiveInt.default(10_000),
  SIMULATOR_RPC_RETRY_COUNT: z.coerce.number().int().nonnegative().default(0),
  SIMULATOR_RECEIPT_TIMEOUT_MS: positiveInt.default(60_000),
  SIMULATOR_RECEIPT_POLL_INTERVAL_MS: positiveInt.default(50),
  SIMULATOR_TIMEOUT_MS: positiveInt.default(30_000),
  SIMULATOR_MAX_RESTARTS: z.coerce.number().int().nonnegative().default(3),
  SIMULATOR_RESTART_WINDOW_MS: positiveInt.default(300_000),
  SIMULATOR_RESTART_BACKOFF_MS: z.coerce.number().int().nonnegative().default(500),
  SIMULATOR_MAX_SESSIONS: positiveInt.default(4),
  SIMULATOR_SESSION_WAIT_MS: positiveInt.default(10_000),
  SIMULATOR_SESSION_TIMEOUT_MS: positiveInt.default(120_000),

  /** Also log each run's host-only record (real addresses, amounts, reports). Development only. */
  ORCHESTRATOR_LOG_RAW: z.stringbool().default(false),

  /**
   * How long a checked request waits for the user to approve and start sending, in milliseconds. After that the
   * simulation is considered stale and the request must be proposed again. No effect once a transaction is sent.
   */
  EXECUTION_TICKET_TTL_MS: positiveInt.default(900_000),
  /** Blocks on top of a transaction before its step counts as confirmed. */
  EXECUTION_CONFIRMATIONS: positiveInt.default(1),
  /** How long one verification waits for a receipt before answering "pending" (the client asks again). */
  EXECUTION_RECEIPT_TIMEOUT_MS: positiveInt.default(60_000),
  EXECUTION_RPC_TIMEOUT_MS: positiveInt.default(10_000),
  /** Per-request limit for the MCP tools' external HTTP calls (Etherscan, CoinGecko). */
  HTTP_TIMEOUT_MS: positiveInt.default(10_000),
  /** Base URL, including the API version, for Activity portfolio quotes. */
  COINPAPRIKA_API_BASE_URL: z.preprocess((value) => value === '' ? undefined : value, httpUrl.optional()),
  /** Optional base URL override for fiat_fetch (e.g. https://api.coinpaprika.com/v1). Defaults to CoinGecko when unset. */
  FIAT_FETCH_URL: z.preprocess((value) => value === '' ? undefined : value, httpUrl.optional()),
  /** HTTP + WebSocket server. Optional here so other entry points (MCP, scripts) still load; server.ts requires them. */
  HTTP_HOST: z.string().min(1).default('127.0.0.1'),
  HTTP_PORT: port.default(8_787),
  /** Comma-separated browser origins allowed by CORS and the WebSocket Origin check, e.g. "http://localhost:5173". */
  HTTP_ALLOWED_ORIGINS: z
    .string()
    .default('')
    .transform((value) => value.split(',').map((origin) => origin.trim()).filter(Boolean))
    .pipe(z.array(z.string().refine((origin) => {
      try {
        return new URL(origin).origin === origin;
      } catch {
        return false;
      }
    }, 'each origin must look like "https://host[:port]" with no path or trailing slash'))),
  /** Set only when running behind a reverse proxy, so req.ip is the client's address and not the proxy's. */
  HTTP_TRUST_PROXY: z.stringbool().default(false),

  /** SIWE domain the frontend puts in the signed message, e.g. "localhost:5173" or "app.example.com". */
  AUTH_SIWE_DOMAIN: z.string().min(1).optional(),
  /** Comma-separated chain ids users may sign in on, e.g. "1,11155111". */
  AUTH_CHAIN_IDS: z
    .string()
    .regex(/^\s*\d+(\s*,\s*\d+)*\s*$/, 'must be comma-separated chain ids')
    .transform((value) => value.split(',').map((id) => Number(id.trim())))
    .optional(),
  /** RPC used to verify smart-account (EIP-1271/6492) signatures. */
  AUTH_RPC_URL: httpUrl.optional(),
  /** How long a persistent login remains valid across browser and server restarts. Max 7 days. */
  AUTH_SESSION_TTL_MS: positiveInt.max(7 * 24 * 60 * 60_000).default(12 * 60 * 60_000),

  /** Module that implements the chat agent runtime (core/src/chat/agent-runtime.ts). Relative to core/. */
  CHAT_AGENT_MODULE: z.string().min(1).default('../agents/openai-sdk/src/minimal/chat-runtime.ts'),
  /** Longest chat message accepted, in characters. */
  CHAT_MAX_TEXT_CHARS: positiveInt.max(60_000).default(8_000),
  /** A whole turn (firewall + agent) is aborted after this long. */
  CHAT_RUN_TIMEOUT_MS: positiveInt.default(1800000),
  /** Turns one user may have running at once, across all their chats. */
  CHAT_MAX_RUNS_PER_USER: positiveInt.max(20).default(2),
  /** Prompts allowed to wait for the (single, serial) firewall worker before new ones are refused. */
  CHAT_MAX_PENDING_FIREWALL: positiveInt.max(100).default(8),

  /** Autopay: a server-held wallet that executes checked tickets without a wallet prompt. Off unless set. */
  AUTOPAY_ENABLED: z.stringbool().default(false),
  /** OS credential-store service holding the autopay master key (separate from the database keys). */
  /**
   * Where the autopay master key lives. os-keyring: the platform credential store (Windows Credential Manager, macOS
   * Keychain, Linux Secret Service). file: a 0600 secret file (64 hex chars) for headless servers, e.g. a Docker or
   * Kubernetes secret mount or systemd LoadCredential.
   */
  AUTOPAY_MASTER_KEY_BACKEND: z.enum(['os-keyring', 'file']).default('os-keyring'),
  AUTOPAY_MASTER_KEY_FILE: z.string().min(1).optional(),
  AUTOPAY_KEYRING_SERVICE: z.string().min(1).default('wallet-agent/autopay-kek/v1'),
  /** How long a session id sent with a chat message stays usable, refreshed by each message that carries it. */
  AUTOPAY_ARM_TTL_MS: positiveInt.max(60 * 60_000).default(15 * 60_000),
  /** Wrong passphrases per user before passphrase actions lock, and for how long. */
  AUTOPAY_MAX_PASSPHRASE_FAILURES: positiveInt.max(20).default(5),
  AUTOPAY_PASSPHRASE_LOCK_MS: positiveInt.default(15 * 60_000),
  /** Longest one autopay session may stay on. Max 7 days. */
  AUTOPAY_MAX_SESSION_MS: positiveInt.max(7 * 24 * 60 * 60_000).default(24 * 60 * 60_000),
  /** Ceilings the user's own budget and per-transaction limit may not exceed, in wei. */
  AUTOPAY_MAX_BUDGET_WEI: z.string().regex(/^[1-9][0-9]{0,77}$/).default('100000000000000000'),
  AUTOPAY_MAX_TX_WEI: z.string().regex(/^[1-9][0-9]{0,77}$/).default('50000000000000000'),
  /** Reserved from the budget per step for gas when the request fixes no gas/fees. */
  AUTOPAY_GAS_RESERVE_WEI: z.string().regex(/^(0|[1-9][0-9]{0,77})$/).default('2000000000000000'),
  AUTOPAY_POLL_INTERVAL_MS: positiveInt.min(250).default(2_000),
  AUTOPAY_STEP_TIMEOUT_MS: positiveInt.default(300_000),
  AUTOPAY_REVEALS_PER_HOUR: positiveInt.max(10).default(3),
}).superRefine((env, ctx) => {
  if (env.ORCHESTRATOR_LOG_RAW && env.NODE_ENV === 'production') {
    ctx.addIssue({
      code: 'custom',
      path: ['ORCHESTRATOR_LOG_RAW'],
      message: 'must not be enabled in production: it writes private values to logs',
    });
  }
  if (env.AUTOPAY_ENABLED && env.AUTOPAY_MASTER_KEY_BACKEND === 'file' && !env.AUTOPAY_MASTER_KEY_FILE) {
    ctx.addIssue({ code: 'custom', path: ['AUTOPAY_MASTER_KEY_FILE'], message: 'is required when AUTOPAY_MASTER_KEY_BACKEND=file' });
  }
  if (!env.SIMULATOR_ENABLED) return;
  if (env.SIMULATOR_FORK_URL === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['SIMULATOR_FORK_URL'],
      message: 'is required when SIMULATOR_ENABLED=true',
    });
  }
  if (env.SIMULATOR_CHAIN_ID === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['SIMULATOR_CHAIN_ID'],
      message: 'is required when SIMULATOR_ENABLED=true',
    });
  }
});

export type LogLevel = z.infer<typeof EnvSchema>['LOG_LEVEL'];

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly log: { readonly level: LogLevel; readonly pretty: boolean; readonly fd: 1 | 2 };
  readonly appDb: {
    readonly path: string;
    readonly keyringService: string;
    readonly busyTimeoutMs: number;
    readonly statementCacheSize: number;
  };
  readonly vault: {
    readonly dbPath: string;
    readonly keyringService: string;
    readonly busyTimeoutMs: number;
  };
  readonly firewall: {
    readonly projectDir: string;
    readonly pythonBin: string;
    readonly workerModule: string;
    readonly preloadModel: boolean;
    readonly startupTimeoutMs: number;
    readonly requestTimeoutMs: number;
    readonly shutdownTimeoutMs: number;
    readonly vaultRpcTimeoutMs: number;
    readonly maxMessageBytes: number;
    readonly model: {
      readonly autoDownload: boolean;
      readonly downloadModule: string;
      readonly revision: string | undefined;
      readonly downloadTimeoutMs: number;
      /** Absolute model directory if INPUT_GUARDRAILS_MODEL_PATH is set; else Python's default applies. */
      readonly path: string | undefined;
    };
    /** INPUT_GUARDRAILS_* variables forwarded verbatim to the Python worker. */
    readonly passthroughEnv: Readonly<Record<string, string>>;
  };
  readonly orchestrator: {
    /** Log each run's host-only record. Never true in production. */
    readonly logRaw: boolean;
  };
  readonly execution: {
    /** Milliseconds a ticket may wait for approval before it expires. */
    readonly ticketTtlMs: number;
    readonly confirmations: number;
    readonly receiptTimeoutMs: number;
    readonly rpcTimeoutMs: number;
    /**
     * RPC endpoint per chain id, from RPC_URL_<chainId> variables (the same names the read-chain tool uses). The
     * verifier reads the chain a ticket is on through this; a chain without an entry cannot be verified.
     */
    readonly rpcUrls: Readonly<Record<number, string>>;
  };
  readonly tools: {
    /** Per-request limit for the MCP tools' external HTTP calls. */
    readonly httpTimeoutMs: number;
    readonly coinPaprikaApiBaseUrl: string | undefined;
    readonly fiatFetchUrl: string | undefined;
  };
  readonly http: {
    readonly host: string;
    readonly port: number;
    readonly allowedOrigins: readonly string[];
    readonly trustProxy: boolean;
  };
  readonly auth: {
    readonly siweDomain: string | undefined;
    readonly chainIds: readonly number[] | undefined;
    readonly rpcUrl: string | undefined;
    readonly sessionTtlMs: number;
  };
  readonly chat: {
    /** Absolute path of the agent runtime module. */
    readonly agentModule: string;
    readonly maxTextChars: number;
    readonly runTimeoutMs: number;
    readonly maxRunsPerUser: number;
    readonly maxPendingFirewall: number;
  };
  readonly autopay: {
    readonly enabled: boolean;
    readonly keyringService: string;
    readonly masterKeyBackend: 'os-keyring' | 'file';
    readonly masterKeyFile: string | undefined;
    readonly armTtlMs: number;
    readonly maxPassphraseFailures: number;
    readonly passphraseLockMs: number;
    readonly maxSessionMs: number;
    readonly maxBudgetWei: bigint;
    readonly maxTxWei: bigint;
    readonly gasReserveWei: bigint;
    readonly pollIntervalMs: number;
    readonly stepTimeoutMs: number;
    readonly revealsPerHour: number;
  };
  readonly simulator: {
    readonly enabled: boolean;
    readonly anvilBin: string;
    readonly forkUrl: string | undefined;
    readonly chainId: number | undefined;
    readonly forkBlockNumber: bigint | undefined;
    readonly host: '127.0.0.1' | 'localhost';
    readonly port: number;
    readonly startupTimeoutMs: number;
    readonly shutdownTimeoutMs: number;
    readonly pollIntervalMs: number;
    readonly rpcTimeoutMs: number;
    readonly rpcRetryCount: number;
    readonly receiptTimeoutMs: number;
    readonly receiptPollIntervalMs: number;
    /** Overall limit for one simulation, including queue wait. On timeout the fork is discarded and restarted. */
    readonly timeoutMs: number;
    /** Fork restarts allowed within restartWindowMs before the simulator fails fast. */
    readonly maxRestarts: number;
    readonly restartWindowMs: number;
    /** First restart delay; doubles with each restart in the window. */
    readonly restartBackoffMs: number;
    /** Most per-request session forks alive at once. */
    readonly maxSessions: number;
    /** How long openSession waits for a free fork slot. */
    readonly sessionWaitMs: number;
    /** Total lifetime of one session fork. */
    readonly sessionTimeoutMs: number;
  };
}

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

const PASSTHROUGH_PREFIX = 'INPUT_GUARDRAILS_';
const RPC_URL_ENV = /^RPC_URL_([1-9][0-9]*)$/;

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
const MODEL_PATH_ENV = 'INPUT_GUARDRAILS_MODEL_PATH';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  const e = parsed.data;

  const rpcUrls: Record<number, string> = {};
  const rpcIssues: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    const match = RPC_URL_ENV.exec(key);
    if (!match?.[1] || value === undefined || value === '') continue;
    const chainId = Number(match[1]);
    if (!Number.isSafeInteger(chainId) || chainId <= 0 || !isHttpUrl(value)) {
      rpcIssues.push(`${key}: expected an http(s) URL for a positive chain id`);
      continue;
    }
    rpcUrls[chainId] = value;
  }
  if (rpcIssues.length > 0) throw new ConfigError(rpcIssues);

  const passthroughEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(PASSTHROUGH_PREFIX) && value !== undefined) passthroughEnv[key] = value;
  }

  return Object.freeze({
    nodeEnv: e.NODE_ENV,
    orchestrator: { logRaw: e.ORCHESTRATOR_LOG_RAW },
    execution: {
      ticketTtlMs: e.EXECUTION_TICKET_TTL_MS,
      confirmations: e.EXECUTION_CONFIRMATIONS,
      receiptTimeoutMs: e.EXECUTION_RECEIPT_TIMEOUT_MS,
      rpcTimeoutMs: e.EXECUTION_RPC_TIMEOUT_MS,
      rpcUrls: Object.freeze(rpcUrls),
    },
    tools: {
      httpTimeoutMs: e.HTTP_TIMEOUT_MS,
      coinPaprikaApiBaseUrl: e.COINPAPRIKA_API_BASE_URL,
      fiatFetchUrl: e.FIAT_FETCH_URL,
    },
    http: {
      host: e.HTTP_HOST,
      port: e.HTTP_PORT,
      allowedOrigins: e.HTTP_ALLOWED_ORIGINS,
      trustProxy: e.HTTP_TRUST_PROXY,
    },
    auth: {
      siweDomain: e.AUTH_SIWE_DOMAIN,
      chainIds: e.AUTH_CHAIN_IDS,
      rpcUrl: e.AUTH_RPC_URL,
      sessionTtlMs: e.AUTH_SESSION_TTL_MS,
    },
    chat: {
      agentModule: path.resolve(CORE_ROOT, e.CHAT_AGENT_MODULE),
      maxTextChars: e.CHAT_MAX_TEXT_CHARS,
      runTimeoutMs: e.CHAT_RUN_TIMEOUT_MS,
      maxRunsPerUser: e.CHAT_MAX_RUNS_PER_USER,
      maxPendingFirewall: e.CHAT_MAX_PENDING_FIREWALL,
    },
    autopay: {
      enabled: e.AUTOPAY_ENABLED,
      keyringService: e.AUTOPAY_KEYRING_SERVICE,
      masterKeyBackend: e.AUTOPAY_MASTER_KEY_BACKEND,
      masterKeyFile: e.AUTOPAY_MASTER_KEY_FILE === undefined ? undefined : path.resolve(CORE_ROOT, e.AUTOPAY_MASTER_KEY_FILE),
      armTtlMs: e.AUTOPAY_ARM_TTL_MS,
      maxPassphraseFailures: e.AUTOPAY_MAX_PASSPHRASE_FAILURES,
      passphraseLockMs: e.AUTOPAY_PASSPHRASE_LOCK_MS,
      maxSessionMs: e.AUTOPAY_MAX_SESSION_MS,
      maxBudgetWei: BigInt(e.AUTOPAY_MAX_BUDGET_WEI),
      maxTxWei: BigInt(e.AUTOPAY_MAX_TX_WEI),
      gasReserveWei: BigInt(e.AUTOPAY_GAS_RESERVE_WEI),
      pollIntervalMs: e.AUTOPAY_POLL_INTERVAL_MS,
      stepTimeoutMs: e.AUTOPAY_STEP_TIMEOUT_MS,
      revealsPerHour: e.AUTOPAY_REVEALS_PER_HOUR,
    },
    log: { level: e.LOG_LEVEL, pretty: e.LOG_PRETTY, fd: e.LOG_DESTINATION === 'stdout' ? (1 as const) : (2 as const) },
    appDb: {
      path: e.APP_DB_PATH,
      keyringService: e.APP_DB_KEYRING_SERVICE,
      busyTimeoutMs: e.APP_DB_BUSY_TIMEOUT_MS,
      statementCacheSize: e.APP_DB_STATEMENT_CACHE_SIZE,
    },
    vault: {
      dbPath: e.VAULT_DB_PATH,
      keyringService: e.VAULT_KEYRING_SERVICE,
      busyTimeoutMs: e.VAULT_BUSY_TIMEOUT_MS,
    },
    firewall: {
      projectDir: e.FIREWALL_PROJECT_DIR,
      pythonBin: e.FIREWALL_PYTHON_BIN,
      workerModule: e.FIREWALL_WORKER_MODULE,
      preloadModel: e.FIREWALL_PRELOAD_MODEL,
      startupTimeoutMs: e.FIREWALL_STARTUP_TIMEOUT_MS,
      requestTimeoutMs: e.FIREWALL_REQUEST_TIMEOUT_MS,
      shutdownTimeoutMs: e.FIREWALL_SHUTDOWN_TIMEOUT_MS,
      vaultRpcTimeoutMs: e.FIREWALL_VAULT_RPC_TIMEOUT_MS,
      maxMessageBytes: e.FIREWALL_MAX_MESSAGE_BYTES,
      model: {
        autoDownload: e.FIREWALL_AUTO_DOWNLOAD_MODEL,
        downloadModule: e.FIREWALL_MODEL_DOWNLOAD_MODULE,
        revision: e.FIREWALL_MODEL_REVISION,
        downloadTimeoutMs: e.FIREWALL_MODEL_DOWNLOAD_TIMEOUT_MS,
        // Python resolves relative paths against its cwd, which is the project dir.
        path: passthroughEnv[MODEL_PATH_ENV]
          ? path.resolve(e.FIREWALL_PROJECT_DIR, passthroughEnv[MODEL_PATH_ENV])
          : undefined,
      },
      passthroughEnv: Object.freeze(passthroughEnv),
    },
    simulator: {
      enabled: e.SIMULATOR_ENABLED,
      anvilBin: e.SIMULATOR_ANVIL_BIN,
      forkUrl: e.SIMULATOR_FORK_URL,
      chainId: e.SIMULATOR_CHAIN_ID,
      forkBlockNumber: e.SIMULATOR_FORK_BLOCK === 'latest'
        ? undefined
        : BigInt(e.SIMULATOR_FORK_BLOCK),
      host: e.SIMULATOR_HOST,
      port: e.SIMULATOR_PORT,
      startupTimeoutMs: e.SIMULATOR_STARTUP_TIMEOUT_MS,
      shutdownTimeoutMs: e.SIMULATOR_SHUTDOWN_TIMEOUT_MS,
      pollIntervalMs: e.SIMULATOR_POLL_INTERVAL_MS,
      rpcTimeoutMs: e.SIMULATOR_RPC_TIMEOUT_MS,
      rpcRetryCount: e.SIMULATOR_RPC_RETRY_COUNT,
      receiptTimeoutMs: e.SIMULATOR_RECEIPT_TIMEOUT_MS,
      receiptPollIntervalMs: e.SIMULATOR_RECEIPT_POLL_INTERVAL_MS,
      timeoutMs: e.SIMULATOR_TIMEOUT_MS,
      maxRestarts: e.SIMULATOR_MAX_RESTARTS,
      restartWindowMs: e.SIMULATOR_RESTART_WINDOW_MS,
      restartBackoffMs: e.SIMULATOR_RESTART_BACKOFF_MS,
      maxSessions: e.SIMULATOR_MAX_SESSIONS,
      sessionWaitMs: e.SIMULATOR_SESSION_WAIT_MS,
      sessionTimeoutMs: e.SIMULATOR_SESSION_TIMEOUT_MS,
    },
  });
}

let cached: AppConfig | null = null;

/** Process-wide config, parsed once from process.env on first use. */
export function getConfig(): AppConfig {
  cached ??= loadConfig();
  return cached;
}

/** Replace the process-wide config (tests, or entry points that build config themselves). */
export function setConfig(config: AppConfig | null): void {
  cached = config;
}
