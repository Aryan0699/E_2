import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { transactionVisualizationRoutes } from '../../../src/http/routes/transaction_visualization.routes.js';
import type { TransactionVisualizationRepository } from '../../../src/repositories/transaction-visualization.repository.js';
import { bearer, fakeAuth, serve, type Served } from './_helpers.js';

let last: unknown;
const visualization = {
  flow(userId: string, ticketId: string) {
    last = { userId, ticketId };
    return ticketId === 'owned' ? { ticketId } : null;
  },
  month(userId: string, year: number, month: number, timezone: string, chainId: number) {
    last = { userId, year, month, timezone, chainId };
    return { days: [] };
  },
} as unknown as TransactionVisualizationRepository;
let srv: Served;
before(async () => { srv = await serve('/chat/transactions', transactionVisualizationRoutes({ auth: fakeAuth(), visualization })); });
after(() => srv.close());
const get = (path: string) => fetch(srv.url(path), { headers: bearer() });

test('flow uses the authenticated user and hides missing or foreign tickets', async () => {
  assert.equal((await get('/owned/flow')).status, 200);
  assert.deepEqual(last, { userId: 'user-1', ticketId: 'owned' });
  assert.equal((await get('/other/flow')).status, 404);
  assert.equal((await get('/bad%20id/flow')).status, 400);
  assert.equal((await fetch(srv.url('/owned/flow'))).status, 401);
});

test('month validates the calendar and timezone, and scopes to the signed-in chain', async () => {
  assert.equal((await get('/stats/month?year=2026&month=3&tz=Asia%2FKolkata')).status, 200);
  assert.deepEqual(last, { userId: 'user-1', year: 2026, month: 3, timezone: 'Asia/Kolkata', chainId: 1 });
  assert.equal((await get('/stats/month?year=2026&month=13')).status, 400);
  assert.equal((await get('/stats/month?year=2026&month=3&tz=Wrong%2FZone')).status, 400);
  assert.equal((await get('/stats/month?year=2026&month=3&userId=bob')).status, 400);
});

test('trace returns the ticket turn events for the signed-in user only', async () => {
  const traced = await serve('/chat/transactions', transactionVisualizationRoutes({
    auth: fakeAuth(),
    visualization,
    trace: { forTicketScoped: (userId, ticketId) => (userId === 'user-1' && ticketId === 'owned'
      ? { chatSessionId: 'chat-1', events: [{ id: 1, turnId: 't', kind: 'tool', label: 'resolve <Contact_1>', status: 'success', output: 'sent to <Contact_1>', createdAt: 1 }] }
      : null) },
    rehydrate: ({ chatSessionId }) => (text) => chatSessionId === 'chat-1' ? text.replaceAll('<Contact_1>', 'alice.eth') : text,
  }));
  try {
    const owned = await fetch(traced.url('/owned/trace'), { headers: bearer() });
    assert.equal(owned.status, 200);
    const body = (await owned.json()) as { events: { label: string; output?: string }[] };
    assert.equal(body.events.length, 1);
    // Placeholders are restored for the owner in what is sent.
    assert.equal(body.events[0]!.label, 'resolve alice.eth');
    assert.equal(body.events[0]!.output, 'sent to alice.eth');
    const other = await fetch(traced.url('/other/trace'), { headers: bearer() });
    assert.deepEqual(await other.json(), { events: [] });
    assert.equal((await fetch(traced.url('/owned/trace'))).status, 401);
  } finally {
    traced.close();
  }
});
