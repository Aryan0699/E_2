import type { RequestHandler } from 'express';
import type { InputFirewall } from '../../firewall/index.js';

/** A readiness probe must answer quickly even if the worker is busy or stuck. */
const READY_TIMEOUT_MS = 5_000;

export interface HealthControllerDeps {
  readonly firewall: InputFirewall;
}

export function createHealthController({ firewall }: HealthControllerDeps) {
  /** Is the process up? Never checks dependencies, so a slow dependency can't get a healthy process restarted. */
  const live: RequestHandler = (_req, res) => {
    res.json({ status: 'ok' });
  };

  /** Can it serve chat? False while the firewall model is still loading (can take minutes) or if the worker died. */
  const ready: RequestHandler = async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const health = await withTimeout(firewall.health(), READY_TIMEOUT_MS);
      const isReady = health.worker === 'ready';
      res.status(isReady ? 200 : 503).json({
        status: isReady ? 'ready' : 'not_ready',
        firewall: { worker: health.worker, components: health.components },
      });
    } catch {
      res.status(503).json({ status: 'not_ready', firewall: { worker: 'unreachable' } });
    }
  };

  return { live, ready };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
