// Cancel-prompt feature: the run registry, and the /chat/runs routes over real HTTP.
//
// The routes run in a real Express app with the real authenticate/validate/error-handler
// middleware; only Auth is a stub (two fixed tokens). Each HTTP call prints one line:
//
//   → POST /chat/runs/run-1/stop  [alice]  ← 202 {"runId":"run-1","status":"stopping"}
//
// Run on its own:  node --import tsx --test test/unit/http/cancel_prompt.test.ts

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import express from 'express';

import { AuthError, type Auth, type Session } from '../../../src/auth.js';
import { errorHandler, notFound } from '../../../src/http/middleware/error-handler.js';
import { requestId } from '../../../src/http/middleware/request-id.js';
import { cancelPromptRoutes } from '../../../src/http/routes/cancel_prompt.routes.js';
import {
  DEFAULT_STOP_REASON,
  RunAlreadyActiveError,
  RunRegistry,
} from '../../../src/http/services/cancel_prompt.registry.js';
import { createLogger } from '../../../src/logger/logger.js';

// ─── Terminal output ─────────────────────────────────────────────────────────

const C = { dim: '\x1b[2m', cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', reset: '\x1b[0m' };

function show(line: string): void {
  console.log(`    ${line}`);
}

function colourFor(status: number): string {
  return status < 300 ? C.green : status < 500 ? C.yellow : C.red;
}

// ─── Registry (no HTTP) ──────────────────────────────────────────────────────

describe('RunRegistry', () => {
  let runs: RunRegistry;
  let clock: number;

  beforeEach(() => {
    clock = 1_000_000;
    runs = new RunRegistry({ now: () => clock, sweepIntervalMs: 60_000 });
  });

  test('start registers a live run with a fresh, unaborted signal', () => {
    const { runId, signal } = runs.start('alice', 'chat-1', 'run-1');
    show(`${C.cyan}start${C.reset} alice/chat-1 → runId=${runId}, signal.aborted=${signal.aborted}`);
    assert.equal(runId, 'run-1');
    assert.equal(signal.aborted, false);
    assert.deepEqual(runs.listActive('alice').map((r) => [r.runId, r.status]), [['run-1', 'running']]);
    runs.close();
  });

  test('stop aborts the signal with the reason; a second stop is harmless', () => {
    const { signal } = runs.start('alice', 'chat-1', 'run-1');
    const first = runs.stop('run-1', 'alice', 'user clicked stop');
    show(`${C.cyan}stop #1${C.reset} → ${first.kind}; signal.aborted=${signal.aborted}, reason="${signal.reason}"`);
    const second = runs.stop('run-1', 'alice');
    show(`${C.cyan}stop #2${C.reset} → ${second.kind} (same answer, nothing new aborted)`);

    assert.equal(first.kind, 'stopping');
    assert.equal(signal.aborted, true);
    assert.equal(signal.reason, 'user clicked stop');
    assert.equal(second.kind, 'stopping');
    assert.equal(runs.get('run-1', 'alice')?.cancelReason, 'user clicked stop');
    runs.close();
  });

  test('stop without a reason uses the default reason', () => {
    const { signal } = runs.start('alice', 'chat-1', 'run-1');
    runs.stop('run-1', 'alice');
    assert.equal(signal.reason, DEFAULT_STOP_REASON);
    runs.close();
  });

  test("another user cannot see or stop someone else's run", () => {
    const { signal } = runs.start('alice', 'chat-1', 'run-1');
    const result = runs.stop('run-1', 'bob');
    show(`${C.cyan}bob stops alice's run${C.reset} → ${result.kind}; alice's signal.aborted=${signal.aborted}`);
    assert.equal(result.kind, 'not_found');
    assert.equal(signal.aborted, false);
    assert.equal(runs.get('run-1', 'bob'), undefined);
    assert.deepEqual(runs.listActive('bob'), []);
    runs.close();
  });

  test('a finished run cannot be stopped; late or double finish is ignored', () => {
    runs.start('alice', 'chat-1', 'run-1');
    runs.finish('run-1', 'completed');
    runs.finish('run-1', 'failed'); // late duplicate: ignored
    const result = runs.stop('run-1', 'alice');
    show(`${C.cyan}stop after finish${C.reset} → ${JSON.stringify(result)}`);
    assert.deepEqual(result, { kind: 'finished', finalStatus: 'completed' });
    assert.deepEqual(runs.listActive('alice'), []);
    runs.close();
  });

  test('a stopped run ends as cancelled when the agent reports it', () => {
    runs.start('alice', 'chat-1', 'run-1');
    runs.stop('run-1', 'alice');
    clock += 1_500;
    runs.finish('run-1', 'cancelled');
    const run = runs.get('run-1', 'alice')!;
    show(`${C.cyan}after finish${C.reset} → status=${run.status}, ran ${run.finishedAt! - run.startedAt} ms`);
    assert.equal(run.status, 'cancelled');
    assert.equal(run.finishedAt! - run.startedAt, 1_500);
    runs.close();
  });

  test('only one live run per chat session; other sessions are independent', () => {
    runs.start('alice', 'chat-1', 'run-1');
    assert.throws(() => runs.start('alice', 'chat-1', 'run-2'), RunAlreadyActiveError);
    assert.doesNotThrow(() => runs.start('alice', 'chat-2', 'run-3'));
    runs.finish('run-1', 'completed');
    assert.doesNotThrow(() => runs.start('alice', 'chat-1', 'run-4'), 'a new run once the old one finished');
    show(`${C.cyan}active for alice${C.reset} → ${runs.listActive('alice').map((r) => r.runId).join(', ')}`);
    runs.close();
  });

  test('abortAll stops every live run, then refuses new runs and new stops', () => {
    const a = runs.start('alice', 'chat-1', 'run-1');
    const b = runs.start('bob', 'chat-9', 'run-2');
    const aborted = runs.abortAll();
    show(`${C.cyan}abortAll${C.reset} → aborted ${aborted} runs; reasons: "${a.signal.reason}", "${b.signal.reason}"`);
    assert.equal(aborted, 2);
    assert.equal(a.signal.aborted && b.signal.aborted, true);
    assert.throws(() => runs.start('alice', 'chat-5'));
    assert.equal(runs.stop('run-1', 'alice').kind, 'shutting_down');
    runs.close();
  });

  test('sweep forgets finished runs after the retention period, never live ones', () => {
    runs = new RunRegistry({ now: () => clock, finishedRetentionMs: 10_000 });
    runs.start('alice', 'chat-1', 'old');
    runs.finish('old', 'completed');
    runs.start('alice', 'chat-2', 'live');
    clock += 10_001;
    runs.sweep();
    show(`${C.cyan}after sweep${C.reset} → old=${runs.get('old', 'alice') ? 'kept' : 'removed'}, live=${runs.get('live', 'alice')?.status}`);
    assert.equal(runs.get('old', 'alice'), undefined);
    assert.equal(runs.get('live', 'alice')?.status, 'running');
    runs.close();
  });
});

// ─── Routes over real HTTP ───────────────────────────────────────────────────

const TOKENS: Record<string, Session> = {
  'tok-alice': session('alice'),
  'tok-bob': session('bob'),
};

function session(userId: string): Session {
  return {
    sessionId: `login-${userId}`,
    userId,
    address: '0x0000000000000000000000000000000000000001',
    accountType: 'eoa',
    chainId: 1,
    actor: 'user',
    expiresAt: Date.now() + 3_600_000,
  } as Session;
}

/** Only what authenticate() calls; unknown tokens fail like the real Auth. */
const fakeAuth = {
  authenticate(token: string): Session {
    const found = TOKENS[token];
    if (!found) throw new AuthError('TOKEN_INVALID');
    return found;
  },
} as unknown as Auth;

describe('/chat/runs routes', () => {
  let server: Server;
  let base: string;
  let runs: RunRegistry;

  before(async () => {
    runs = new RunRegistry();
    // Same middleware order as src/http/app.ts, minus logging and CORS.
    const app = express();
    app.use(requestId());
    app.use(express.json({ limit: '32kb' }));
    app.use('/chat/runs', cancelPromptRoutes({ auth: fakeAuth, runs }));
    app.use(notFound());
    app.use(errorHandler(createLogger({ level: 'fatal', pretty: false, fd: 2 })));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    runs.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** One HTTP call, printed as a single readable line. */
  async function call(method: 'GET' | 'POST', path: string, who?: 'alice' | 'bob', body?: unknown) {
    const headers: Record<string, string> = {};
    if (who) headers['Authorization'] = `Bearer tok-${who}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    const shown = json && typeof json === 'object' ? { ...json, ...(json.requestId ? { requestId: '…' } : {}) } : json;
    show(
      `${C.dim}→${C.reset} ${method.padEnd(4)} ${path.padEnd(28)} ${C.dim}[${who ?? 'no login'}]${C.reset}` +
        `  ${C.dim}←${C.reset} ${colourFor(res.status)}${res.status}${C.reset} ${JSON.stringify(shown)}`,
    );
    return { status: res.status, json, headers: res.headers };
  }

  test('no login → 401 on every route', async () => {
    assert.equal((await call('GET', '/chat/runs/active')).status, 401);
    assert.equal((await call('POST', '/chat/runs/run-a/stop')).status, 401);
  });

  test('the full flow: active → stop → status → stop again → finished → 409', async () => {
    const { signal } = runs.start('alice', 'chat-1', 'run-a');

    const active = await call('GET', '/chat/runs/active', 'alice');
    assert.equal(active.status, 200);
    assert.deepEqual(active.json.runs.map((r: { runId: string }) => r.runId), ['run-a']);
    assert.equal(active.headers.get('cache-control'), 'no-store');

    const stop = await call('POST', '/chat/runs/run-a/stop', 'alice', { reason: 'user clicked stop' });
    assert.equal(stop.status, 202);
    assert.deepEqual(stop.json, { runId: 'run-a', status: 'stopping' });
    assert.equal(signal.aborted, true, 'the agent signal was aborted');

    const status = await call('GET', '/chat/runs/run-a', 'alice');
    assert.equal(status.status, 200);
    assert.equal(status.json.status, 'stopping');
    assert.equal(status.json.cancelReason, 'user clicked stop');

    const again = await call('POST', '/chat/runs/run-a/stop', 'alice');
    assert.equal(again.status, 202, 'double-clicking Stop is harmless');

    runs.finish('run-a', 'cancelled');
    show(`${C.dim}(agent reports: run-a finished as cancelled)${C.reset}`);
    const late = await call('POST', '/chat/runs/run-a/stop', 'alice');
    assert.equal(late.status, 409);
    assert.equal(late.json.code, 'RUN_ALREADY_FINISHED');
    assert.ok(late.json.requestId, 'errors carry the request id');
  });

  test("another user's run is a 404, exactly like a run that does not exist", async () => {
    const { signal } = runs.start('alice', 'chat-2', 'run-b');
    const bobStop = await call('POST', '/chat/runs/run-b/stop', 'bob');
    const bobGet = await call('GET', '/chat/runs/run-b', 'bob');
    const missing = await call('GET', '/chat/runs/no-such-run', 'alice');
    assert.equal(bobStop.status, 404);
    assert.equal(bobGet.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(bobStop.json.code, missing.json.code, 'same answer: run ids cannot be probed');
    assert.equal(signal.aborted, false, "alice's run was not touched");
    runs.finish('run-b', 'completed');
  });

  test('bad input → 400: invalid run id, unknown body field, reason too long', async () => {
    runs.start('alice', 'chat-3', 'run-c');
    assert.equal((await call('GET', '/chat/runs/bad!id', 'alice')).status, 400);
    assert.equal((await call('POST', '/chat/runs/run-c/stop', 'alice', { reason: 'x', extra: 1 })).status, 400);
    const long = await call('POST', '/chat/runs/run-c/stop', 'alice', { reason: 'x'.repeat(201) });
    assert.equal(long.status, 400);
    assert.equal(long.json.code, 'VALIDATION_FAILED');
    assert.equal(runs.get('run-c', 'alice')?.status, 'running', 'a rejected request stops nothing');
    runs.finish('run-c', 'completed');
  });

  test('an empty body is fine: stops with the default reason', async () => {
    const { signal } = runs.start('alice', 'chat-4', 'run-d');
    assert.equal((await call('POST', '/chat/runs/run-d/stop', 'alice')).status, 202);
    assert.equal(signal.reason, DEFAULT_STOP_REASON);
    runs.finish('run-d', 'cancelled');
  });

  test('during server shutdown a stop answers 503', async () => {
    runs.start('bob', 'chat-9', 'run-e');
    const aborted = runs.abortAll();
    show(`${C.dim}(server shutdown: abortAll stopped ${aborted} run)${C.reset}`);
    const stop = await call('POST', '/chat/runs/run-e/stop', 'bob');
    assert.equal(stop.status, 503);
    assert.equal(stop.json.code, 'SERVER_SHUTTING_DOWN');
  });
});
