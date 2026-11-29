import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInProcessExecutionEvents } from '../../../src/execution/execution-events.js';
import { createStatsHandlers } from '../../../src/http/ws/handlers/stats.handlers.js';
import type { TransactionVisualizationRepository } from '../../../src/repositories/transaction-visualization.repository.js';

test('monthly subscription sends a snapshot, changes only, and stops after unsubscribe', async () => {
  const events = createInProcessExecutionEvents();
  const sent: { type: string; stats?: { total: { count: number } } }[] = [];
  const subscriptions = new Map<string, () => void>();
  let count = 0;
  const visualization = {
    month(userId: string, year: number, month: number, tz: string, chainId: number) {
      assert.deepEqual([userId, year, month, tz, chainId], ['alice', 2026, 3, 'UTC', 1]);
      return { total: { count } };
    },
  } as unknown as TransactionVisualizationRepository;
  const conn = {
    send: (message: { type: string }) => sent.push(message),
    hasSubscription: (key: string) => subscriptions.has(key),
    subscriptionCount: () => subscriptions.size,
    addSubscription: (key: string, stop: () => void) => subscriptions.set(key, stop),
    removeSubscription(key: string) { subscriptions.get(key)?.(); subscriptions.delete(key); },
    logger: { warn() {} },
  };
  const session = { userId: 'alice', chainId: 1 };
  const payload = { year: 2026, month: 3, tz: 'UTC' };
  const handlers = createStatsHandlers({ visualization, events });
  const subscribe = handlers.find((handler) => handler.type === 'stats.month.subscribe')!;
  const unsubscribe = handlers.find((handler) => handler.type === 'stats.month.unsubscribe')!;
  await subscribe.handle({ conn: conn as never, session: session as never, payload, messageId: 'one' });
  assert.equal(sent[0]?.stats?.total.count, 0);
  const update = { ticket: { id: 'ticket', userId: 'alice' }, steps: [] } as never;
  events.publish(update);
  assert.equal(sent.length, 1);
  count = 1;
  events.publish(update);
  assert.equal(sent[1]?.stats?.total.count, 1);
  await unsubscribe.handle({ conn: conn as never, session: session as never, payload, messageId: 'two' });
  count = 2;
  events.publish(update);
  assert.equal(sent.length, 3);
  assert.equal(sent[2]?.type, 'stats.month.unsubscribed');
});
