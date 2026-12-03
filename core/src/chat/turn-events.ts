// turn-events.ts
// One place that records a runtime's ChatEvents for a turn: telemetry (always), trace rows (when the
// owner enabled Advanced mode) and ticket titles. Used for live turns by chat.service and, through
// ChatAgentRuntimeDeps.events, for workflow stages that resume after the turn already returned.

import type { ChatEvent, TurnScope } from './agent-runtime.js';
import { TELEMETRY_EVENT_TYPES } from './agent-runtime.js';
import { agentTelemetry } from './agent-telemetry.js';
import { chatTrace } from './chat-trace.js';
import { cleanTitle, type TitleStore } from './titles.js';

export interface TurnEventDeps {
  readonly trace?: typeof chatTrace | undefined;
  readonly telemetry?: typeof agentTelemetry | undefined;
  readonly titles?: TitleStore | undefined;
  readonly onError?: ((error: unknown, what: string) => void) | undefined;
}

/** Converts a telemetry ChatEvent into its stored row. Returns null for non-telemetry events. */
export function telemetryRow(event: ChatEvent): { type: string; component: string | null; data: Record<string, unknown> } | null {
  if (!TELEMETRY_EVENT_TYPES.has(event.type)) return null;
  const { type, ...rest } = event as ChatEvent & { component?: string };
  const component = typeof rest.component === 'string' ? rest.component : null;
  const { component: _c, ...data } = rest as Record<string, unknown>;
  return { type, component, data };
}

/**
 * Records one event. `tracing` is the turn's Advanced-mode decision (live turns decide once at start;
 * background stages re-check the owner's current setting).
 */
export function recordTurnEvent(deps: TurnEventDeps, scope: TurnScope, event: ChatEvent, tracing: boolean): void {
  const fail = (error: unknown, what: string) => deps.onError?.(error, what);
  const row = telemetryRow(event);
  if (row) {
    try { deps.telemetry?.record(scope, row.type, row.component, row.data); } catch (error) { fail(error, 'telemetry'); }
    return;
  }
  if (event.type === 'trace') {
    if (tracing) {
      try { deps.trace?.append(scope.userId, scope.chatSessionId, scope.turnId, event.details); } catch (error) { fail(error, 'trace'); }
    }
    return;
  }
  if (event.type === 'ticket_ready') {
    const title = cleanTitle(event.title);
    if (title) {
      try { deps.titles?.saveTicketTitle(scope.userId, event.ticketId, title); } catch (error) { fail(error, 'ticket title'); }
    }
  }
}

/** The persistent sink handed to runtimes (ChatAgentRuntimeDeps.events). */
export function createTurnEventSink(deps: TurnEventDeps): (scope: TurnScope) => (event: ChatEvent) => void {
  return (scope) => (event) => {
    let tracing = false;
    if (event.type === 'trace') {
      try { tracing = deps.trace?.enabled(scope.userId) ?? false; } catch { tracing = false; }
    }
    recordTurnEvent(deps, scope, event, tracing);
  };
}
