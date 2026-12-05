/** Local, explicitly selected console view; never changes policy or model input. */
export const debugConsoleMode = () => process.env.CONSOLE_LOG_MODE ?? 'all';
export const focusedConsoleEnabled = () => ['debug', 'firewall'].includes(debugConsoleMode());

let installed = false;
export function installFocusedConsole(target: Console = console): void {
  if (target === console && installed) return;
  if (target === console) installed = true;
  for (const method of ['log', 'info', 'debug', 'warn', 'error', 'dir', 'table', 'trace', 'assert'] as const) {
    const original = target[method].bind(target) as (...args: unknown[]) => void;
    (target[method] as (...args: unknown[]) => void) = (...args: unknown[]) => {
      if (!focusedConsoleEnabled()) original(...args);
    };
  }
}

const SAFE_FIELDS = new Set(['mode', 'source', 'status', 'verdict', 'risk', 'reason', 'code', 'blockingStage',
  'injectionScore', 'suspiciousThreshold', 'blockThreshold', 'placeholderCount', 'durationMs', 'promptBytes',
  'requestChars', 'historyTurns', 'clarificationCount', 'subtaskCount', 'completedStages', 'remainingStages',
  'structured', 'kind', 'workflowOutcome']);

/** Metadata only, including in focused modes. Unknown fields are dropped before formatting. */
export function debugBlock(kind: 'firewall' | 'planner' | 'executor', event: string,
  scope: { turnId?: string; chatSessionId?: string; taskId?: string; subtaskId?: string; invocationId?: string },
  details: Readonly<Record<string, unknown>>): void {
  if (!focusedConsoleEnabled() || (debugConsoleMode() === 'firewall' && kind !== 'firewall')) return;
  try {
    const context = Object.entries(scope).filter(([, value]) => value).map(([key, value]) => `${key}=${value}`).join(' ');
    const body = Object.entries(details).filter(([key, value]) => SAFE_FIELDS.has(key) &&
      (typeof value === 'number' || typeof value === 'boolean' ||
       (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value))))
      .map(([key, value]) => `${key}: ${value}`).join('\n');
    process.stderr.write(`\n[${new Date().toISOString()}] ${kind.toUpperCase()} ${event}${context ? ` | ${context}` : ''}\n${body.split('\n').map((line) => `  ${line}`).join('\n')}\n`);
  } catch { /* Diagnostics cannot interrupt/replay wallet work. */ }
}

export function firewallDebug(event: string, promptId: string | undefined, details: Record<string, unknown>): void {
  if (!focusedConsoleEnabled()) return;
  debugBlock('firewall', event, promptId ? { turnId: promptId } : {}, details);
}
