import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import {
  createExecutionHttpServer,
  createExecutionRuntime,
  type ExecutionRuntime,
  type Verification,
  type VerifyInput,
} from '../../../src/execution/index.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { createExecutionTicket } from '../../../src/repositories/execution-tickets/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { CONTEXT, Harness, UNRESOLVED } from '../orchestrator/fakes.js';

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
let runtime: ExecutionRuntime;
let http: ReturnType<typeof createExecutionHttpServer>;
let base: string;

before(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-http-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  const { executionTicketStore } = await import('../../../src/repositories/execution-tickets/index.js');
  runtime = createExecutionRuntime({ store: executionTicketStore, verifier, logger: null, retryDelayMs: () => 20 });
  runtime.watcher.start();
  http = createExecutionHttpServer({
    service: runtime.service,
    events: runtime.events,
    // Test stand-in for the host's session: the user id comes from a header.
    authenticate: (request) => {
      const userId = request.headers['x-test-user'];
      return typeof userId === 'string' ? { userId, sessionId: 's', source: 'USER' } : undefined;
    },
    basePath: '/api/execution',
    allowedOrigins: [ORIGIN],
    heartbeatMs: 50,
    maxStreamsPerUser: 2,
    logger: null,
  });
  await new Promise<void>((resolve) => http.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.server.address() as AddressInfo).port}/api/execution`;
});

after(async () => {
  await http.close();
  await runtime.watcher.stop();
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
async function newTicket() {
  counter += 1;
  const runId = `http-run-${counter}`;
  const run = await createOrchestrator({ ...new Harness().dependencies(), newRunId: () => runId }).prepare(UNRESOLVED, CONTEXT);
  return createExecutionTicket({ run, context: CONTEXT, ttlMs: 60_000 });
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

/** Reads `ticket` events from an SSE response, as a browser EventSource would. */
async function openEvents(url: string, headers: Record<string, string> = OWNER) {
  const abort = new AbortController();
  const response = await fetch(url, { headers, signal: abort.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let pings = 0;
  return {
    response,
    get pings() { return pings; },
    /** The next `ticket` event's data, or undefined when the stream ended. */
    async next(): Promise<Record<string, any> | undefined> {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (block.startsWith(': ping')) pings += 1;
          const data = block.split('\n').find((line) => line.startsWith('data: '));
          if (block.includes('event: ticket') && data) return JSON.parse(data.slice(6)) as Record<string, any>;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) return undefined;
        buffer += decoder.decode(value, { stream: true });
      }
    },
    close: () => abort.abort(),
  };
}

// --- Requests ----------------------------------------------------------------------------------------------------

test('without a session every route is 401; unknown routes 404; wrong methods 405', async () => {
  const { id } = await newTicket();
  assert.equal((await fetch(`${base}/tickets/${id}`)).status, 401);
  assert.equal((await post(`${base}/tickets/${id}/approve`, {}, { 'content-type': 'application/json' })).status, 401);
  assert.equal((await fetch(`${base}/tickets/${id}/events`)).status, 401);
  assert.equal((await fetch(`${base}/nope`, { headers: OWNER })).status, 404);
  assert.equal((await fetch(`${base}/tickets/${id}/approve`, { headers: OWNER })).status, 405);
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
  const { id, intentHash } = await newTicket();
  const url = `${base}/tickets/${id}/approve`;
  assert.equal((await post(url, { intentHash }, { ...OWNER, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await fetch(url, { method: 'POST', headers: JSON_OWNER, body: '{not json' })).status, 400);
  assert.equal((await post(url, ['array'])).status, 400);
  assert.equal((await post(url, { intentHash, pad: 'x'.repeat(20_000) })).status, 413);
  assert.equal((await post(url, { intentHash: `0x${'ab'.repeat(32)}` })).status, 409);
  assert.equal((await post(url, { intentHash })).status, 200);
});

test('submitting a step answers 202 at once, before the chain has said anything', async () => {
  const { id, intentHash } = await newTicket();
  await post(`${base}/tickets/${id}/approve`, { intentHash });
  const started = Date.now();
  const response = await post(`${base}/tickets/${id}/steps/1`, { txHash: hash() });
  assert.equal(response.status, 202);
  assert.ok(Date.now() - started < 1_000);
  const body = await response.json() as Record<string, any>;
  assert.equal(body['ticket']['status'], 'executing');
  assert.equal(body['steps'][0]['status'], 'submitted');
  assert.equal((await post(`${base}/tickets/${id}/steps/3`, { txHash: hash() })).status, 409, 'out of order');
  assert.equal((await post(`${base}/tickets/${id}/reject`, {})).status, 409, 'cannot reject under a pending step');
});

test('CORS: only allowed origins get access headers; preflight is answered', async () => {
  const { id } = await newTicket();
  const allowed = await fetch(`${base}/tickets/${id}`, { headers: { ...OWNER, origin: ORIGIN } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  const other = await fetch(`${base}/tickets/${id}`, { headers: { ...OWNER, origin: 'https://evil.example' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  const preflight = await fetch(`${base}/tickets/${id}/approve`, { method: 'OPTIONS', headers: { origin: ORIGIN } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);
});

// --- Server-Sent Events ------------------------------------------------------------------------------------------

test('SSE: current state on connect, a push per change, and the stream ends at the final state', async () => {
  const { id, intentHash } = await newTicket();
  const events = await openEvents(`${base}/tickets/${id}/events`);
  assert.equal(events.response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal((await events.next())?.['ticket']['status'], 'awaiting_approval', 'snapshot first');

  await post(`${base}/tickets/${id}/approve`, { intentHash });
  assert.equal((await events.next())?.['ticket']['status'], 'approved');

  for (const stepIndex of [1, 2, 3]) {
    const txHash = hash();
    answers.set(txHash, [{ kind: 'pending' }, confirmed(txHash, stepIndex)]);
    assert.equal((await post(`${base}/tickets/${id}/steps/${stepIndex}`, { txHash })).status, 202);
    const submitted = await events.next();
    assert.equal(submitted?.['steps'][stepIndex - 1]['status'], 'submitted');
    const settled = await events.next();
    assert.equal(settled?.['ticket']['executedSteps'], stepIndex, `the watcher confirmed step ${stepIndex}`);
  }
  assert.equal((await events.next()), undefined, 'the stream closes after succeeded');
  assert.equal(http.handler.openStreams, 0);
});

test('SSE: a transaction that is not for the ticket arrives as a notice', async () => {
  const { id, intentHash } = await newTicket();
  await post(`${base}/tickets/${id}/approve`, { intentHash });
  const events = await openEvents(`${base}/tickets/${id}/events`);
  await events.next();
  const wrong = hash();
  answers.set(wrong, [{ kind: 'not_for_ticket', reason: 'wrong_sender' }]);
  await post(`${base}/tickets/${id}/steps/1`, { txHash: wrong });
  await events.next(); // submitted
  const released = await events.next();
  assert.deepEqual(released?.['notice'], { stepIndex: 1, code: 'tx_not_for_ticket', txHash: wrong });
  assert.equal(released?.['steps'].length, 0);
  events.close();
});

test("SSE: another user's ticket is 404, streams per user are capped, heartbeats keep the stream alive", async () => {
  const { id } = await newTicket();
  assert.equal((await fetch(`${base}/tickets/${id}/events`, { headers: { 'x-test-user': 'mallory' } })).status, 404);

  const a = await openEvents(`${base}/tickets/${id}/events`);
  const b = await openEvents(`${base}/tickets/${id}/events`);
  await a.next();
  await b.next();
  assert.equal((await fetch(`${base}/tickets/${id}/events`, { headers: OWNER })).status, 429);

  await new Promise((resolve) => setTimeout(resolve, 150));
  const pending = a.next(); // reads past the heartbeats
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(a.pings > 0, 'heartbeat comments arrived');
  a.close();
  b.close();
  await pending.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(http.handler.openStreams, 0, 'closed streams are released');
  const c = await openEvents(`${base}/tickets/${id}/events`);
  assert.equal(c.response.status, 200, 'the cap frees up');
  c.close();
});

test('a step left waiting is resumed by a new watcher (restart)', async () => {
  const { id, intentHash } = await newTicket();
  await post(`${base}/tickets/${id}/approve`, { intentHash });
  await runtime.watcher.stop();
  const txHash = hash();
  await post(`${base}/tickets/${id}/steps/1`, { txHash }); // recorded while nothing is watching
  answers.set(txHash, [confirmed(txHash, 1)]);
  const events = await openEvents(`${base}/tickets/${id}/events`);
  assert.equal((await events.next())?.['ticket']['executedSteps'], 0);
  runtime.watcher.start(); // resumes from the database
  assert.equal((await events.next())?.['ticket']['executedSteps'], 1);
  events.close();
});
