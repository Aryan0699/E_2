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

/** Call only with deliberate diagnostic fields, never SDK results, credentials,
 * resolved tool arguments or rejected raw prompts. Firewall result mappings may
 * contain accepted entity values at the user's explicit debugging request. */
export function debugBlock(kind: 'firewall' | 'planner' | 'executor', event: string,
  scope: { turnId?: string; chatSessionId?: string; taskId?: string; subtaskId?: string; invocationId?: string },
  lines: readonly string[]): void {
  if (!focusedConsoleEnabled() || (debugConsoleMode() === 'firewall' && kind !== 'firewall')) return;
  try {
    const context = Object.entries(scope).filter(([, value]) => value).map(([key, value]) => `${key}=${value}`).join(' ');
    const body = lines.join('\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    process.stderr.write(`\n[${new Date().toISOString()}] ${kind.toUpperCase()} ${event}${context ? ` | ${context}` : ''}\n${body.split('\n').map((line) => `  ${line}`).join('\n')}\n`);
  } catch { /* Diagnostics cannot interrupt/replay wallet work. */ }
}

export function firewallDebug(event: string, promptId: string | undefined, details: Record<string, unknown>): void {
  if (!focusedConsoleEnabled()) return;
  debugBlock('firewall', event, promptId ? { turnId: promptId } : {}, Object.entries(details).filter(([, value]) => value !== undefined).map(([key, value]) =>
    `${key}: ${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`));
}
