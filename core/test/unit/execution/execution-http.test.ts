import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';

import { closeDatabase, initDatabase, execute } from '../../../src/db/index.js';
import {
  createExecutionHttpServer,
  createExecutionService,
  createInProcessExecutionEvents,
  type ExecutionEvents,
  type ExecutionService,
  type Verification,
  type VerifyInput,
  recordPreparedRun,
} from '../../../src/execution/index.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { CONTEXT, Harness, UNRESOLVED } from '../orchestrator/fakes.js';

afterEach(() => { execute('DELETE FROM execution_wallet_claims'); execute('DELETE FROM execution_trxn_reference'); execute('DELETE FROM trxn_status'); });

const ORIGIN = 'https://app.example';
const OWNER = { 'x-test-user': CONTEXT.userId };
const JSON_OWNER = { ...OWNER, 'content-type': 'application/json' };

/** Scripted chain: answers queued per hash; unknown hashes stay pending. */
const answers = new Map<string, Verification[]>();
const verifier = {
  async verify(input: VerifyInput): Promise<Verification> {
    return answers.get(input.txHash)?.shift() ?? { kind: 'pending' };
  },
};

let dir: string;
let runtime: { readonly service: ExecutionService; readonly events: ExecutionEvents };
let http: ReturnType<typeof createExecutionHttpServer>;
let base: string;

before(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-http-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  const { executionTicketStore } = await import('../../../src/repositories/execution-tickets/index.js');
  const events = createInProcessExecutionEvents();
  const service = createExecutionService({ store: executionTicketStore, verifier, events, logger: null });
  runtime = { service, events };
  http = createExecutionHttpServer({
    service: runtime.service,
    // Test stand-in for the host's session: the user id comes from a header.
    authenticate: (request) => {
      const userId = request.headers['x-test-user'];
      return typeof userId === 'string' ? { userId, walletId: userId, sessionId: 's', source: 'USER' } : undefined;
    },
    basePath: '/api/execution',
    allowedOrigins: [ORIGIN],
    logger: null,
  });
  await new Promise<void>((resolve) => http.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.server.address() as AddressInfo).port}/api/execution`;
});

after(async () => {
  await http.close();
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
async function newTicket() {
  counter += 1;
  const runId = `http-run-${counter}`;
  const run = await createOrchestrator({ ...new Harness().dependencies(), newRunId: () => runId }).prepare(UNRESOLVED, CONTEXT);
  return recordPreparedRun({ run, raw: UNRESOLVED, context: CONTEXT, ttlMs: 60_000 }).ticket!;
}

let hashCounter = 0;
function hash(): `0x${string}` {
  hashCounter += 1;
  return `0x${(0xabc000 + hashCounter).toString(16).padStart(64, '0')}`;
}

function confirmed(txHash: `0x${string}`, nonce: number): Verification {
  return { kind: 'confirmed', txHash, blockNumber: '101', nonce };
}

const post = (url: string, body: unknown, headers: Record<string, string> = JSON_OWNER) =>
  fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });

/** The bus the service publishes every change on (pushed to clients over the WebSocket). */
function watchBus(ticketId: string) {
  const seen: Array<Record<string, any>> = [];
  const waiters: Array<() => void> = [];
  const stop = runtime.events.subscribe(ticketId, (update) => {
    seen.push(update as unknown as Record<string, any>);
    for (const wake of waiters.splice(0)) wake();
  });
  return {
    /** Resolves with the first update (already seen or future) that matches. */
    async until(predicate: (update: Record<string, any>) => boolean): Promise<Record<string, any>> {
      for (;;) {
        const hit = seen.find(predicate);
        if (hit) return hit;
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
    stop,
  };
}

// --- Requests ----------------------------------------------------------------------------------------------------

test('without a session every route is 401; unknown routes 404; wrong methods 405', async () => {
  const { id } = await newTicket();
  assert.equal((await fetch(`${base}/tickets/${id}`)).status, 401);
  assert.equal((await post(`${base}/tickets/${id}/steps/1/claim`, {}, { 'content-type': 'application/json' })).status, 401);
  assert.equal((await fetch(`${base}/tickets/${id}/events`, { headers: OWNER })).status, 404, 'no SSE route any more');
  assert.equal((await fetch(`${base}/nope`, { headers: OWNER })).status, 404);
  assert.equal((await fetch(`${base}/tickets/${id}/steps/1/claim`, { headers: OWNER })).status, 405);
});

test("the owner reads the ticket; another user's is 404", async () => {
  const { id } = await newTicket();
  const own = await fetch(`${base}/tickets/${id}`, { headers: OWNER });
  assert.equal(own.status, 200);
  const body = await own.json() as Record<string, any>;
  assert.equal(body['ticket']['status'], 'awaiting_approval');
  assert.equal(body['ticket']['transactionRequests'].length, 3);
  assert.equal(own.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(`${base}/tickets/${id}`, { headers: { 'x-test-user': 'mallory' } })).status, 404);
});

test('POST bodies must be small JSON objects', async () => {
  const { id } = await newTicket();
  const url = `${base}/tickets/${id}/steps/1/claim`;
  assert.equal((await post(url, {}, { ...OWNER, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await fetch(url, { method: 'POST', headers: JSON_OWNER, body: '{not json' })).status, 400);
  assert.equal((await post(url, ['array'])).status, 400);
  assert.equal((await post(url, { pad: 'x'.repeat(20_000) })).status, 413);
  assert.equal((await post(url, {})).status, 200);
  // Concurrent second claim on same step is rejected with 409.
  assert.equal((await post(url, {})).status, 409);
});

async function authorizeFirstStep(id: string): Promise<string> {
  const url = `${base}/tickets/${id}/steps/1`;
  const claim = await post(`${url}/claim`, {});
  assert.equal(claim.status, 200);
  const { attemptId } = (await claim.json()).steps[0];
  assert.equal((await post(`${url}/authorize`, { attemptId })).status, 200);
  return attemptId;
}

test('submitting a step answers 202 at once, before the chain has said anything', async () => {
  const { id } = await newTicket();
  const attemptId = await authorizeFirstStep(id);
  const started = Date.now();
  const response = await post(`${base}/tickets/${id}/steps/1`, { txHash: hash(), attemptId });
  assert.equal(response.status, 202);
  assert.ok(Date.now() - started < 1_000);
  const body = await response.json() as Record<string, any>;
  assert.equal(body['ticket']['status'], 'executing');
  assert.equal(body['steps'][0]['status'], 'submitted');
  assert.equal((await post(`${base}/tickets/${id}/steps/3`, { txHash: hash() })).status, 409, 'out of order');
  assert.equal((await post(`${base}/tickets/${id}/reject`, {})).status, 200, 'only unsent steps are cancelled');
});

test('CORS: only allowed origins get access headers; preflight is answered', async () => {
  const { id } = await newTicket();
  const allowed = await fetch(`${base}/tickets/${id}`, { headers: { ...OWNER, origin: ORIGIN } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  const other = await fetch(`${base}/tickets/${id}`, { headers: { ...OWNER, origin: 'https://evil.example' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  const preflight = await fetch(`${base}/tickets/${id}/reject`, { method: 'OPTIONS', headers: { origin: ORIGIN } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);
});

test('a step left waiting is reconciled by verifyStep', async () => {
  const { id } = await newTicket();
  const attemptId = await authorizeFirstStep(id);
  const txHash = hash();
  await post(`${base}/tickets/${id}/steps/1`, { txHash, attemptId });
  answers.set(txHash, [confirmed(txHash, 1)]);
  const bus = watchBus(id);
  await runtime.service.verifyStep({ ticketId: id, stepIndex: 1 });
  const settled = await bus.until((update) => update['ticket']['executedSteps'] === 1);
  assert.equal(settled['ticket']['executedSteps'], 1);
  bus.stop();
});


test('HTTP wallet claims skip one item and submit later items before delayed receipts', async () => {
  const ticket = await newTicket();
  const path = `${base}/tickets/${ticket.id}`;
  const bus = watchBus(ticket.id);
  const first = await (await post(`${path}/steps/1/claim`, {})).json() as any;
  assert.equal(first.ok, true);
  assert.equal(first.steps[0].status, 'claiming');
  assert.equal((await post(`${path}/steps/1/claim`, {})).status, 409);
  const attempt1 = first.steps[0].attemptId;
  assert.equal((await post(`${path}/steps/1/authorize`, { attemptId: attempt1 })).status, 200);
  const one = hash();
  assert.equal((await post(`${path}/steps/1`, { txHash: one, attemptId: attempt1 })).status, 202);
  const second = await (await post(`${path}/steps/2/claim`, {})).json() as any;
  assert.equal(second.ok, true);
  const attempt2 = second.steps.find((step: any) => step.stepIndex === 2).attemptId;
  assert.equal((await post(`${path}/steps/2/authorize`, { attemptId: attempt2 })).status, 200);
  assert.equal((await post(`${path}/steps/2/release`, { attemptId: attempt2, walletRejected: true })).status, 200);
  const third = await (await post(`${path}/steps/3/claim`, {})).json() as any;
  const attempt3 = third.steps.find((step: any) => step.stepIndex === 3).attemptId;
  assert.equal((await post(`${path}/steps/3/authorize`, { attemptId: attempt3 })).status, 200);
  const three = hash();
  assert.equal((await post(`${path}/steps/3`, { txHash: three, attemptId: attempt3 })).status, 202);
  const pending = await (await fetch(path, { headers: OWNER })).json() as any;
  assert.equal(pending.ticket.executedSteps, 0);
  assert.deepEqual(pending.steps.map((step: any) => step.status), ['submitted', 'skipped', 'submitted']);
  answers.set(three, [confirmed(three, 30)]);
  answers.set(one, [confirmed(one, 10)]);
  await runtime.service.verifyStep({ ticketId: ticket.id, stepIndex: 3 });
  await runtime.service.verifyStep({ ticketId: ticket.id, stepIndex: 1 });
  const final = await bus.until((update) => update.ticket.status === 'partially_succeeded');
  assert.equal(final.ticket.executedSteps, 2);
  bus.stop();
});
