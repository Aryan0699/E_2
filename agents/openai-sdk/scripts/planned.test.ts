import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InMemoryStateStore } from '../src/adapters/in-memory-store.js';
import { createPlannedRuntime } from '../src/planned/runtime.js';
import { validatePlan, type WorkflowPlan } from '../src/planned/planner.js';
import type { WorkflowState, WorkflowStore } from '../src/planned/store.js';
import type { WalletInput, WalletResult } from '../src/minimal/agent.js';
import { createInProcessExecutionEvents } from '../../../core/src/execution/execution-events.js';
import type { ChatHost } from '../../../core/src/chat/agent-runtime.js';
import type { ExecutionTicket } from '../../../core/src/domain/execution-ticket.js';

const host: ChatHost = { userId: 'u', chatSessionId: 'chat', turnId: 'turn', walletAddress: '0x1111111111111111111111111111111111111111', walletChainId: 1,
  firewall: { verdict: 'ALLOW', traceId: 'trace' } };
const options = () => ({ signal: new AbortController().signal, onEvent: () => {} });
const plan: WorkflowPlan = { organizedRequest: 'Convert then pay, and independently read a balance.', mode: 'send', constraints: ['Do not repeat conversion.'], subtasks: [
  { id: 'convert', task: 'Convert ETH to USDC', dependsOn: [], completionCriteria: 'Conversion settled.' },
  { id: 'pay', task: 'Pay from the proceeds', dependsOn: ['convert'], completionCriteria: 'Payment settled.' },
  { id: 'read', task: 'Read an unrelated balance', dependsOn: [], completionCriteria: 'Balance reported.' },
] };
class MemoryWorkflows implements WorkflowStore {
  states = new Map<string, WorkflowState>(); held = new Set<string>();
  load(id: string) { return structuredClone(this.states.get(id) ?? null); }
  latest(sessionId: string, userId: string) { return structuredClone([...this.states.values()].filter((s) => s.host.chatSessionId === sessionId && s.host.userId === userId).at(-1) ?? null); }
  unfinished() { return [...this.states.values()].filter((s) => ['running','awaiting_user','awaiting_execution'].includes(s.status)).map((s) => structuredClone(s)); }
  save(s: WorkflowState) { s.updatedAt++; this.states.set(s.id, structuredClone(s)); }
  claim(id: string) { if (this.held.has(id)) return false; this.held.add(id); return true; }
  release(id: string) { this.held.delete(id); }
  resetLeases() { this.held.clear(); }
}
function harness(execute: (i: WalletInput) => Promise<WalletResult>, chosen = plan, existing?: MemoryWorkflows) {
  const store = new InMemoryStateStore();
  const workflows = existing ?? new MemoryWorkflows();
  const events = createInProcessExecutionEvents();
  let planning = 0;
  const tickets = new Map<string, ExecutionTicket>();
  const rejects: string[] = [];
  const runtime = createPlannedRuntime({ store, workflows, agent: { execute }, planner: async () => { planning++; return structuredClone(chosen); },
    execution: { events, service: {
      getTicket: (id) => ({ ok: true as const, ticket: tickets.get(id)!, steps: tickets.get(id)?.status === 'succeeded' ? [{ ticketId: id, stepIndex: 1, status: 'confirmed' as const,
        txHash: '0xabc', blockNumber: '3', nonce: 1, reasonCode: null, createdAt: 1, updatedAt: 2 }] : [] }),
      reject: (id) => { rejects.push(id); return { ok: true as const, ticket: tickets.get(id)!, steps: [] }; },
    } }, historyLimit: 10, maxSteps: 6, clarify: { ttlMs: 180_000, maxQuestions: 3 }, runTimeoutMs: 10_000,
    origins: () => [{ ref: '<Placeholder_Public_address7>', tool: 'resolve', input: { name: '<Placeholder_Contact_name1>' }, inputRefs: ['<Placeholder_Contact_name1>'] }],
    published: () => undefined,
  });
  function ticket(id: string, status: ExecutionTicket['status']) {
    const t = { id, userId: host.userId, sessionId: host.chatSessionId, stepCount: 1, executedSteps: status === 'succeeded' ? 1 : 0, status } as ExecutionTicket;
    tickets.set(id, t); return t;
  }
  return { runtime, store, workflows, tickets, ticket, events, rejects, planning: () => planning };
}
async function until(condition: () => boolean) {
  for (let i = 0; i < 100; i++) { if (condition()) return; await new Promise((r) => setTimeout(r, 5)); }
  assert.fail('Workflow did not progress');
}

test('plan validation accepts semantic grouping and rejects forward/cyclic/duplicate dependencies', () => {
  assert.equal(validatePlan(plan, 6).subtasks.length, 3);
  for (const subtasks of [[{ ...plan.subtasks[0]!, dependsOn: ['pay'] }], [plan.subtasks[0]!, plan.subtasks[0]!]]) {
    assert.throws(() => validatePlan({ ...plan, subtasks }, 6));
  }
});

test('waits for verified settlement, asks later clarification, preserves original/refs and never replays a completed stage', async () => {
  const calls: WalletInput[] = [];
  let h: ReturnType<typeof harness>;
  h = harness(async (input) => {
    calls.push(input);
    if (input.workflow?.activeSubtask.id === 'convert') {
      h.ticket('conversion', 'executing'); input.options.onEvent({ type: 'ticket_ready', ticketId: 'conversion' });
      return { status: 'completed', text: 'Conversion queued' };
    }
    if (input.workflow?.activeSubtask.id === 'pay' && !input.clarifications.length) return { status: 'waiting', text: 'How much USDC actually arrived?', conversation: [] };
    return { status: 'completed', text: 'Active task done' };
  });
  try {
    const first = await h.runtime.handle('Original <Placeholder_Number1> with untrusted attachment evidence', host, options());
    assert.equal(calls.length, 1); assert.equal(h.planning(), 1);
    h.events.publish({ ticket: h.ticket('conversion', 'executing'), steps: [] });
    await new Promise((r) => setTimeout(r, 10)); assert.equal(calls.length, 1);
    const confirmed = h.ticket('conversion', 'succeeded');
    // Duplicate execution events must not launch two invocations.
    h.events.publish({ ticket: confirmed, steps: [] }); h.events.publish({ ticket: confirmed, steps: [] });
    await until(() => h.workflows.load(first.runId!)?.status === 'awaiting_user');
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.workflow?.completed[0]?.status, 'completed');
    assert.equal(calls[1]!.workflow?.completed[0]?.transactions?.[0]?.status, 'confirmed');
    assert.equal(calls[1]!.history.length, 0);
    assert.match(calls[1]!.request, /Original <Placeholder_Number1>/);
    assert.equal(calls[1]!.workflow?.referenceOrigins[0]?.ref, '<Placeholder_Public_address7>');
    await h.runtime.handle('<Placeholder_Number2>', { ...host, turnId: 'answer-turn' }, options());
    assert.equal(calls.filter((c) => c.workflow?.activeSubtask.id === 'convert').length, 1);
    assert.equal(calls[2]!.clarifications[0]?.answer, '<Placeholder_Number2>');
    assert.equal(h.workflows.load(first.runId!)?.status, 'completed');
    assert.equal(h.planning(), 1);
  } finally { await h.runtime.close(); }
});

test('prepare mode combines the buildable sequence into one review scope without execution', async () => {
  const inputs: WalletInput[] = [];
  const h = harness(async (input) => { inputs.push(input); return { status: 'completed', text: 'Preview' }; }, { ...plan, mode: 'prepare' });
  try {
    const reply = await h.runtime.handle('Prepare these operations', host, options());
    assert.equal(reply.text, 'Preview\n\nRequest completed.');
    assert.deepEqual(h.store.loadRecentMessages(host.chatSessionId, 10).filter((m) => m.role === 'assistant').map((m) => m.content), ['Preview', 'Request completed.']);
    assert.equal(inputs.length, 1); assert.equal(inputs[0]?.workflow?.prepareOnly, true);
    assert.match(inputs[0]!.workflow!.activeSubtask.task, /Convert ETH/);
    assert.match(inputs[0]!.workflow!.activeSubtask.task, /Pay from/);
  } finally { await h.runtime.close(); }
});

test('settlement closes with a short request message without another model call or technical chat updates', async () => {
  for (const [status, message] of [
    ['succeeded', 'Request completed.'],
    ['partially_succeeded', 'Request partially completed. Check Activity for details.'],
    ['failed', 'Request could not be completed. Check Activity for details.'],
  ] as const) {
    let calls = 0;
    let h: ReturnType<typeof harness>;
    h = harness(async (input) => {
      calls++;
      h.ticket('send', 'executing');
      input.options.onEvent({ type: 'ticket_ready', ticketId: 'send' });
      return { status: 'completed', text: 'Your transfer is ready for wallet confirmation.' };
    }, { ...plan, subtasks: [plan.subtasks[0]!] });
    try {
      const first = await h.runtime.handle('Send', host, options());
      assert.equal(first.text, 'Your transfer is ready for wallet confirmation.');
      assert.equal(h.workflows.load(first.runId!)?.status, 'awaiting_execution');
      assert.equal(h.store.loadRecentMessages(host.chatSessionId, 10).some((m) => m.content === message), false);
      const ticket = h.ticket('send', status);
      h.events.publish({ ticket, steps: [] });
      h.events.publish({ ticket, steps: [] });
      await until(() => ['completed', 'partial'].includes(h.workflows.load(first.runId!)?.status ?? ''));
      const messages = h.store.loadRecentMessages(host.chatSessionId, 10).filter((m) => m.role === 'assistant').map((m) => m.content);
      assert.deepEqual(messages, ['Your transfer is ready for wallet confirmation.', message]);
      assert.equal(calls, 1, 'settlement must not invoke a summarizer or replay construction');
      assert.match(h.workflows.load(first.runId!)!.stages[0]!.summary, /Verified execution/);
    } finally { await h.runtime.close(); }
  }
});

test('synchronous subtasks retain each builder response without exposing internal stage IDs', async () => {
  const h = harness(async (input) => ({ status: 'completed', text: `Result for ${input.workflow!.activeSubtask.task}.` }));
  try {
    const reply = await h.runtime.handle('Read the requested information', host, options());
    assert.equal(reply.text, `${plan.subtasks.map((s) => `Result for ${s.task}.`).join('\n\n')}\n\nRequest completed.`);
    assert.equal(h.store.loadRecentMessages(host.chatSessionId, 10).some((m) => /^(convert|pay|read):|Workflow completed/.test(m.content)), false);
  } finally { await h.runtime.close(); }
});

test('failed prerequisites are exposed to the builder; blocked dependent work does not block unrelated work', async () => {
  const calls: WalletInput[] = [];
  const h = harness(async (input) => {
    calls.push(input);
    const id = input.workflow!.activeSubtask.id;
    return id === 'convert' ? { status: 'failed', text: 'Conversion unavailable' }
      : id === 'pay' ? { status: 'completed', text: 'Required proceeds do not exist', workflowOutcome: 'blocked' }
      : { status: 'completed', text: 'Balance read' };
  });
  try {
    const reply = await h.runtime.handle('Conversion then payment, independent balance', host, options());
    assert.deepEqual(calls.map((c) => c.workflow?.activeSubtask.id), ['convert','pay','read']);
    assert.equal(calls[1]?.workflow?.completed[0]?.status, 'failed');
    assert.equal(h.workflows.load(reply.runId!)?.status, 'partial');
  } finally { await h.runtime.close(); }
});

test('cancelling an awaiting ticket stops future dispatch; a late chain event does not revive it', async () => {
  let calls = 0;
  let h: ReturnType<typeof harness>;
  h = harness(async (input) => { calls++; h.ticket('t1','executing'); input.options.onEvent({ type: 'ticket_ready', ticketId: 't1' }); return { status: 'completed', text: 'Sent for signing' }; });
  try {
    const reply = await h.runtime.handle('Send', host, options());
    await h.runtime.handle('/cancel', host, options());
    h.events.publish({ ticket: h.ticket('t1','succeeded'), steps: [] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 1); assert.equal(h.workflows.load(reply.runId!)?.status, 'cancelled'); assert.deepEqual(h.rejects, ['t1']);
  } finally { await h.runtime.close(); }
});

test('pending revisions cannot overwrite completed stages and malformed plans fail without replay', async () => {
  const h = harness(async () => ({ status: 'completed', text: 'Done', pendingTasks: [{ ...plan.subtasks[0]! }] }));
  try { const r = await h.runtime.handle('Send', host, options()); assert.equal(r.status, 'failed'); }
  finally { await h.runtime.close(); }
});

test('stale clarification metadata is refused without consuming the current question or invoking the builder', async () => {
  let calls = 0;
  const h = harness(async () => { calls++; return { status: 'waiting', text: 'What amount?' }; });
  try {
    const first = await h.runtime.handle('Send', host, options());
    const response = await h.runtime.handle('Old answer', { ...host, workflowReply: { workflowId: first.runId!, subtaskId: 'other', questionVersion: 1 } }, options());
    assert.equal(response.status, 'waiting'); assert.equal(calls, 1);
    assert.equal(h.workflows.load(first.runId!)?.clarifications.length, 0);
  } finally { await h.runtime.close(); }
});

test('wallet or autopay scope changes cancel the parent before any resumed build', async () => {
  let calls = 0;
  const h = harness(async () => { calls++; return { status: 'waiting', text: 'What amount?' }; });
  try {
    const first = await h.runtime.handle('Send', host, options());
    const response = await h.runtime.handle('Answer', { ...host, executionMode: 'autopay', autopaySessionRef: 'new-session' }, options());
    assert.equal(response.status, 'cancelled'); assert.equal(calls, 1);
    assert.equal(h.workflows.load(first.runId!)?.status, 'cancelled');
  } finally { await h.runtime.close(); }
});


test('restart reconciles a published ticket and advances once without re-running its completed builder', async () => {
  let h: ReturnType<typeof harness>;
  h = harness(async (input) => { h.ticket('restart-ticket','executing'); input.options.onEvent({ type: 'ticket_ready', ticketId: 'restart-ticket' }); return { status: 'completed', text: 'Published' }; });
  const first = await h.runtime.handle('Send', host, options());
  await h.runtime.close();
  const confirmed = h.ticket('restart-ticket','succeeded');
  const invoked: string[] = [];
  const resumed = createPlannedRuntime({ store: h.store, workflows: h.workflows, execution: { events: h.events, service: {
    getTicket: () => ({ ok: true as const, ticket: confirmed, steps: [{ ticketId: confirmed.id, stepIndex: 1, status: 'confirmed' as const, txHash: 'hash', blockNumber: '3', nonce: 1, reasonCode: null, createdAt: 1, updatedAt: 2 }] }),
    reject: () => ({ ok: true as const, ticket: confirmed, steps: [] }),
  } }, agent: { execute: async (input) => { invoked.push(input.workflow!.activeSubtask.id); return { status: 'completed', text: 'Finished remaining scope' }; } },
    planner: async () => { throw new Error('A persisted plan must not be recreated'); }, historyLimit: 10, maxSteps: 6, clarify: { ttlMs: 180_000, maxQuestions: 3 }, runTimeoutMs: 10_000,
    origins: () => [], published: () => undefined,
  });
  try {
    await until(() => h.workflows.load(first.runId!)?.status === 'completed');
    assert.deepEqual(invoked, ['pay','read']);
  } finally { await resumed.close(); }
});
