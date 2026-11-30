import { runTicket, type RunnerDependencies, type RunnerOutcome, type RunnerProgress } from './runner.js';
import type { TicketUpdate } from './types.js';

interface State { readonly busy: boolean; readonly progress?: RunnerProgress; readonly outcome?: RunnerOutcome }
const idle: State = { busy: false };
const states = new Map<string, State>();
const jobs = new Map<string, Promise<RunnerOutcome>>();
const wallets = new Map<string, Promise<unknown>>();
const starts = new Set<string>();
const listeners = new Set<() => void>();
const publish = (id: string, state: State) => { states.set(id, state); listeners.forEach((listener) => listener()); };

/** App-lifetime ownership: navigation/unmounting a view never starts or cancels a second wallet request. */
export const executionController = {
  requestStart: (id: string) => { starts.add(id); listeners.forEach((listener) => listener()); },
  takeStart: (id: string) => starts.delete(id),
  get: (id: string): State => states.get(id) ?? idle,
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  run(start: TicketUpdate, deps: RunnerDependencies): Promise<RunnerOutcome> {
    const id = start.ticket.id;
    const existing = jobs.get(id);
    if (existing) return existing;
    const walletKey = `${start.ticket.chainId}:${start.ticket.account.address.toLowerCase()}`;
    publish(id, { busy: true });
    const job = (wallets.get(walletKey) ?? Promise.resolve()).catch(() => undefined).then(() => runTicket(start, {
      ...deps, onProgress: (progress) => publish(id, { busy: true, progress }),
    })).then((outcome) => { publish(id, { busy: false, outcome }); return outcome; }, (error: unknown) => {
      const outcome: RunnerOutcome = { outcome: 'uncertain_broadcast', stepIndex: 0, error };
      publish(id, { busy: false, outcome });
      return outcome;
    }).finally(() => { jobs.delete(id); if (wallets.get(walletKey) === job) wallets.delete(walletKey); });
    jobs.set(id, job);
    wallets.set(walletKey, job);
    return job;
  },
};
