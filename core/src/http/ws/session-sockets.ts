import type { WebSocket } from 'ws';

/**
 * Which open sockets belong to which auth session. REST logout uses this to
 * close a session's sockets, so a revoked token can't keep a live connection.
 */
export class SessionSockets {
  readonly #bySession = new Map<string, Set<WebSocket>>();

  add(sessionId: string, ws: WebSocket): void {
    let set = this.#bySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.#bySession.set(sessionId, set);
    }
    set.add(ws);
  }

  remove(sessionId: string, ws: WebSocket): void {
    const set = this.#bySession.get(sessionId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) this.#bySession.delete(sessionId);
  }

  closeSession(sessionId: string, code: number, reason: string): void {
    const set = this.#bySession.get(sessionId);
    if (!set) return;
    // Copy: each close triggers remove(), which mutates the set.
    for (const ws of [...set]) ws.close(code, reason);
  }
}
