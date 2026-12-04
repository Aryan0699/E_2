import { pino, type Logger } from 'pino';
import { getConfig, type AppConfig } from '../config/env.js';
import { redactUrlSecrets } from '../mcp/utils/errors.js';
import { focusedConsoleEnabled } from './debug-console.js';

export type { Logger };

/**
 * Defense in depth: these paths must never reach logs even if a caller passes a
 * whole object by mistake. Prompt text, sanitized text, entity originals and
 * key material are all sensitive.
 */
export const REDACT_PATHS = [
  'prompt',
  '*.prompt',
  'sanitized_prompt',
  '*.sanitized_prompt',
  'sanitizedPrompt',
  '*.sanitizedPrompt',
  'placeholder_value',
  '*.placeholder_value',
  'normalized_value',
  '*.normalized_value',
  'key',
  '*.key',
  // Autopay secrets: never logged even if an object holding one is passed by mistake.
  'privateKey',
  '*.privateKey',
  'secret',
  '*.secret',
  'authMac',
  '*.authMac',
  'signature',
  '*.signature',
  'wrappedDek',
  '*.wrappedDek',
  'passphrase',
  '*.passphrase',
  'autopaySessionId',
  '*.autopaySessionId',
  'sessionToken',
  '*.sessionToken',
  // Provider keys (Settings → API keys) and HTTP auth headers.
  'apiKey',
  '*.apiKey',
  'authorization',
  '*.authorization',
];

export interface LoggerOptions {
  readonly service?: string;
  /** File descriptor for log output: 1 (stdout, default) or 2 (stderr, for CLIs). */
  readonly fd?: 1 | 2;
}

function sanitizeLoggedError(err: unknown, depth = 0): unknown {
  const serialized = pino.stdSerializers.err(err as Error);
  if (!serialized || typeof serialized !== 'object') return serialized;
  const out: Record<string, unknown> = { ...serialized };
  if (typeof out['message'] === 'string') out['message'] = redactUrlSecrets(out['message']);
  if (typeof out['stack'] === 'string') out['stack'] = redactUrlSecrets(out['stack']);
  if (typeof out['url'] === 'string') out['url'] = redactUrlSecrets(out['url']);
  if (Array.isArray(out['metaMessages'])) {
    out['metaMessages'] = out['metaMessages'].map((m) => (typeof m === 'string' ? redactUrlSecrets(m) : m));
  }
  if (out['cause'] && depth < 6) {
    out['cause'] = sanitizeLoggedError(out['cause'], depth + 1);
  }
  return out;
}

export function createLogger(config: AppConfig['log'], options: LoggerOptions = {}): Logger {
  const { service = 'core', fd = config.fd } = options;
  const base = {
    level: focusedConsoleEnabled() ? 'silent' : config.level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    serializers: { err: (err: unknown) => sanitizeLoggedError(err) },
  };
  if (config.pretty) {
    return pino({
      ...base,
      transport: {
        target: 'pino-pretty',
        options: { destination: fd, colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' },
      },
    });
  }
  return pino(base, pino.destination({ fd, sync: false }));
}

let root: Logger | null = null;

/** Process-wide root logger, built from getConfig() on first use. Use `.child({ module })`. */
export function getLogger(): Logger {
  root ??= createLogger(getConfig().log);
  return root;
}

/** Replace the process-wide logger (e.g. a CLI that logs to stderr, or tests). */
export function setLogger(logger: Logger | null): void {
  root = logger;
}
