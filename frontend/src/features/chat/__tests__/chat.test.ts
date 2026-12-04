import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { sessionStore } from "../../auth/session";

import type { SocketLike } from "../../realtime/socket";
import { resetPasswordWithWallet, resumeWalletSession, signInWithAccount } from "../accountSignIn";
import { createLiveChatBackend, progressLabel } from "../backend";
import type { ChatBackend } from "../backend";
import { uploadChatFiles } from "../useChatSession";
import { ChatRequestError, RealtimeClient } from "../../realtime/socket";

interface Sent {
  readonly id: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

/** A scripted WebSocket: the test opens it, feeds it server messages and closes it. */
class FakeSocket implements SocketLike {
  readyState = 0;
  readonly sent: Sent[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  send(data: string) {
    this.sent.push(JSON.parse(data) as Sent);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  last(type: string) {
    return [...this.sent].reverse().find((m) => m.type === type)!;
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('eight used slots reject three files before uploading; a two-file retry succeeds', async () => {
  const uploads: string[] = [];
  const files = [{ name: 'a.pdf' }, { name: 'b.pdf' }, { name: 'c.pdf' }] as File[];
  const backend = {
    uploadCapacity: async () => 2,
    upload: async (_chat: string, _file: File) => {
      const id = `upload-${uploads.length + 1}`;
      uploads.push(id);
      return id;
    },
  } as unknown as ChatBackend;
  await assert.rejects(uploadChatFiles(backend, 'chat', files, new AbortController().signal), /Only 2 attachment slots/);
  assert.deepEqual(uploads, []);
  assert.deepEqual(await uploadChatFiles(backend, 'chat', files.slice(0, 2), new AbortController().signal),
    ['upload-1', 'upload-2']);
});

test('a mid-batch upload failure releases earlier files before retry', async () => {
  const pending = new Set<string>();
  let attempts = 0;
  const backend = {
    uploadCapacity: async () => 3,
    upload: async () => {
      attempts++;
      if (attempts === 3) throw new Error('upload failed');
      const id = `upload-${attempts}`;
      pending.add(id);
      return id;
    },
    discardUpload: async (_chat: string, id: string) => { pending.delete(id); },
  } as unknown as ChatBackend;
  const files = [{}, {}, {}] as File[];
  await assert.rejects(uploadChatFiles(backend, 'chat', files, new AbortController().signal), /upload failed/);
  assert.equal(pending.size, 0);
});

test("deletion targets only the selected conversation and keeps transaction history", async () => {
  const session = vi.spyOn(sessionStore, "load").mockReturnValue({
    token: "test-token", address: "0x0000000000000000000000000000000000000001", chainId: 1,
  } as NonNullable<ReturnType<typeof sessionStore.load>>);
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
  try {
    await setup().backend.delete("chat/id");
    assert.equal(fetcher.mock.calls.length, 1);
    const [url, options] = fetcher.mock.calls[0]!;
    assert.ok(String(url).endsWith("/chat/sessions/chat%2Fid"));
    assert.equal(options?.method, "DELETE");
    assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer test-token");
  } finally {
    session.mockRestore();
    fetcher.mockRestore();
  }
});

function setup(events?: Parameters<typeof createLiveChatBackend>[2]) {
  const sockets: FakeSocket[] = [];
  const authLost: string[] = [];
  const chat = new RealtimeClient({
    url: "ws://test/ws",
    getToken: () => "tok",
    onAuthLost: (code) => authLost.push(code),
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
  });
  /** Opens the current socket and answers auth. */
  const connect = async () => {
    await tick();
    const s = sockets.at(-1)!;
    s.open();
    assert.deepEqual(s.sent[0], { id: s.last("auth").id, type: "auth", payload: { token: "tok" } });
    s.receive({ type: "auth.ok", replyTo: s.last("auth").id });
    await tick();
    return s;
  };
  return { chat, sockets, authLost, connect, backend: createLiveChatBackend(chat, undefined, events) };
}

test("authenticates first, then routes replies to their request", async () => {
  const { backend, connect } = setup();
  const listing = backend.list();
  const s = await connect();
  const req = s.last("chat.list");
  assert.deepEqual(req.payload, { limit: 50 });
  s.receive({ type: "chat.list.result", replyTo: "other", chats: [] }); // not ours: ignored
  s.receive({
    type: "chat.list.result",
    replyTo: req.id,
    chats: [{ chatSessionId: "c1", title: null, messageCount: 4, createdAt: 1, updatedAt: 2 }],
  });
  assert.deepEqual(await listing, [{ id: "c1", title: "New conversation", messages: [], messageCount: 4, updatedAt: 2 }]);
});

test('advanced mode setting and trace subscription replay live events', async () => {
  const { backend, connect } = setup();
  const setting = backend.advancedMode!();
  const socket = await connect();
  socket.receive({ type: 'chat.settings.result', replyTo: socket.last('chat.settings.get').id, advancedMode: false });
  assert.equal(await setting, false);
  const update = backend.setAdvancedMode!(true);
  await tick();
  socket.receive({ type: 'chat.settings.result', replyTo: socket.last('chat.settings.set').id, advancedMode: true });
  assert.equal(await update, true);

  const seen: number[] = [];
  const watching = backend.watchTrace!('chat-id', 'turn-id', (event) => seen.push(event.id));
  await tick();
  socket.receive({ type: 'chat.trace.snapshot', replyTo: socket.last('chat.trace.subscribe').id, turnId: 'turn-id',
    events: [{ id: 1, turnId: 'turn-id', kind: 'firewall', label: 'Input firewall', status: 'running', createdAt: 1 }] });
  const stop = await watching;
  socket.receive({ type: 'chat.trace', turnId: 'turn-id',
    event: { id: 2, turnId: 'turn-id', kind: 'firewall', label: 'Input firewall', status: 'success', createdAt: 2 } });
  assert.deepEqual(seen, [1, 2]);
  stop();
  await tick();
  assert.equal(socket.last('chat.trace.unsubscribe').payload.turnId, 'turn-id');
});

test('chat history retains the turn link needed to reopen an old reply trace', async () => {
  const { backend, connect } = setup();
  const loading = backend.history!('chat-id');
  const socket = await connect();
  socket.receive({ type: 'chat.history.result', replyTo: socket.last('chat.history').id, chatSessionId: 'chat-id',
    messages: [{ role: 'assistant', content: 'Done.', createdAt: 100, turnId: 'turn-1', traceAvailable: true }] });
  const messages = await loading;
  assert.equal(messages[0]?.turnId, 'turn-1');
  assert.equal(messages[0]?.traceAvailable, true);
});

test('watchTrace resubscribes after a WebSocket drop and receives new events', async () => {
  const { backend, connect, sockets } = setup();
  const seen: number[] = [];
  const watching = backend.watchTrace!('chat-id', 'turn-id', (event) => seen.push(event.id));
  const s1 = await connect();
  s1.receive({
    type: 'chat.trace.snapshot',
    replyTo: s1.last('chat.trace.subscribe').id,
    turnId: 'turn-id',
    events: [{ id: 1, turnId: 'turn-id', kind: 'firewall', label: 'Input firewall', status: 'running', createdAt: 1 }],
  });
  const stop = await watching;

  s1.drop(1006);
  await new Promise((resolve) => setTimeout(resolve, 330));
  const s2 = await connect();
  assert.equal(sockets.length, 2);
  const resub = s2.last('chat.trace.subscribe');
  assert.deepEqual(resub.payload, { chatSessionId: 'chat-id', turnId: 'turn-id', after: 0 });
  s2.receive({
    type: 'chat.trace.snapshot',
    replyTo: resub.id,
    turnId: 'turn-id',
    events: [
      { id: 1, turnId: 'turn-id', kind: 'firewall', label: 'Input firewall', status: 'running', createdAt: 1 },
      { id: 2, turnId: 'turn-id', kind: 'firewall', label: 'Input firewall', status: 'success', createdAt: 2 },
    ],
  });
  await tick();
  assert.deepEqual(seen, [1, 1, 2]);
  stop();
  await tick();
  assert.equal(s2.last('chat.trace.unsubscribe').payload.turnId, 'turn-id');
});

test("chat.send streams progress and ends with the answer (warning first if the input was suspicious)", async () => {
  const { backend, connect } = setup();
  const labels: string[] = [];
  const sending = backend.send("c1", "balance?", { signal: new AbortController().signal, onProgress: (l) => labels.push(l) });
  const s = await connect();
  const req = s.last("chat.send");
  assert.deepEqual(req.payload, { chatSessionId: "c1", text: "balance?", executionMode: "wallet", contractMode: false });
  for (const m of [
    { type: "chat.accepted", turnId: "t", advancedMode: true },
    { type: "chat.status", turnId: "t", event: { type: "firewall" } },
    { type: "chat.warning", turnId: "t", code: "INPUT_SUSPICIOUS", message: "careful" },
    { type: "chat.status", turnId: "t", event: { type: "step", index: 0, total: 2, state: "started" } },
    { type: "chat.answer", turnId: "t", runId: "r", status: "completed", text: "5 ETH" },
  ]) s.receive({ ...m, replyTo: req.id });
  const [user, reply] = await sending;
  assert.deepEqual(user!.content, [{ kind: "text", text: "balance?" }]);
  assert.deepEqual(reply!.content, [{ kind: "warning", text: "careful" }, { kind: "text", text: "5 ETH" }]);
  assert.equal(reply!.turnId, 't');
  assert.equal(reply!.traceAvailable, true);
  assert.deepEqual(labels, ["Checking your message", "Step 1 of 2"]);
});

test('Autopay requires explicit opt-in for each request, carries no secret, and reports its ticket mode', async () => {
  let ticket: unknown;
  const { backend, connect, chat } = setup({ onTicketReady: (...args) => { ticket = args; } });
  const signal = new AbortController().signal;
  const manual = backend.send('c1', 'send normally', { signal });
  const socket = await connect();
  const first = socket.last('chat.send');
  assert.deepEqual(first.payload, { chatSessionId: 'c1', text: 'send normally', executionMode: 'wallet', contractMode: false });
  socket.receive({ type: 'chat.answer', replyTo: first.id, text: 'Done' });
  await manual;

  const automatic = backend.send('c1', 'send automatically', { signal, executionMode: 'autopay' });
  await tick();
  const second = socket.last('chat.send');
  // v2: only the per-message option travels; the server picks the user's own active vault.
  assert.deepEqual(second.payload, { chatSessionId: 'c1', text: 'send automatically', executionMode: 'autopay', contractMode: false });
  socket.receive({ type: 'chat.status', replyTo: second.id, event: { type: 'ticket_ready', ticketId: 'ticket-auto', executionMode: 'autopay' } });
  socket.receive({ type: 'chat.answer', replyTo: second.id, text: 'Sent through Autopay' });
  await automatic;
  assert.deepEqual(ticket, ['ticket-auto', 'c1', 'autopay']);
  chat.close();
});

test('seed-word review sends the user decision for the same turn before the final reply', async () => {
  const { backend, connect } = setup();
  const counts: number[] = [];
  const sending = backend.send('c1', 'numbered words', {
    signal: new AbortController().signal,
    onSeedReview: async (count) => { counts.push(count); return true; },
  });
  const socket = await connect();
  const send = socket.last('chat.send');
  socket.receive({ type: 'chat.accepted', replyTo: send.id, turnId: 'turn-1' });
  socket.receive({ type: 'chat.seed_review', replyTo: send.id, turnId: 'turn-1', seedWordCount: 12 });
  await tick();
  assert.deepEqual(counts, [12]);
  const decision = socket.last('chat.seed_review');
  assert.deepEqual(decision.payload, { chatSessionId: 'c1', turnId: 'turn-1', approved: true });
  socket.receive({ type: 'chat.seed_review.result', replyTo: decision.id, turnId: 'turn-1' });
  socket.receive({ type: 'chat.answer', replyTo: send.id, turnId: 'turn-1', runId: 'r', status: 'completed', text: 'Done' });
  assert.deepEqual((await sending)[1]!.content, [{ kind: 'text', text: 'Done' }]);
});

test("question, blocked and chat.error map to the page's message kinds", async () => {
  const { backend, connect } = setup();
  const signal = new AbortController().signal;
  const q = backend.send("c1", "send eth", { signal });
  const s = await connect();
  s.receive({ type: "chat.question", replyTo: s.last("chat.send").id, turnId: "t", runId: "r", text: "Which wallet?" });
  assert.deepEqual((await q)[1]!.content, [{ kind: "clarification", text: "Which wallet?", options: [] }]);

  const b = backend.send("c1", "seed words…", { signal });
  await tick();
  s.receive({ type: 'chat.accepted', replyTo: s.last('chat.send').id, turnId: 't', advancedMode: true });
  s.receive({ type: "chat.blocked", replyTo: s.last("chat.send").id, turnId: "t", reasonCode: "SECRET", message: "Blocked.", historyText: "[Message withheld because it may contain sensitive information]" });
  const blockedMessages = await b;
  assert.deepEqual(blockedMessages[0]!.content, [{ kind: 'text', text: '[Message withheld because it may contain sensitive information]' }]);
  const blockedReply = blockedMessages[1]!;
  assert.deepEqual(blockedReply.content, [{ kind: "warning", text: "Blocked." }]);
  assert.equal(blockedReply.turnId, 't');
  assert.equal(blockedReply.traceAvailable, true);

  const e = backend.send("c1", "hi", { signal });
  await tick();
  s.receive({ type: "chat.error", replyTo: s.last("chat.send").id, turnId: "t", code: "FIREWALL_UNAVAILABLE", message: "Input check is unavailable" });
  await assert.rejects(e, (err) => err instanceof ChatRequestError && err.code === "FIREWALL_UNAVAILABLE");
});

test("an error reply rejects the request (e.g. CHAT_BUSY before acceptance)", async () => {
  const { backend, connect } = setup();
  const sending = backend.send("c1", "hi", { signal: new AbortController().signal });
  const s = await connect();
  s.receive({ type: "error", replyTo: s.last("chat.send").id, code: "CHAT_BUSY", message: "still answering" });
  await assert.rejects(sending, (err) => err instanceof ChatRequestError && err.message === "still answering");
});

test("stop sends chat.cancel; the turn still ends with its own reply", async () => {
  const { backend, connect } = setup();
  const stop = new AbortController();
  const sending = backend.send("c1", "long task", { signal: stop.signal });
  const s = await connect();
  const send = s.last("chat.send");
  stop.abort();
  await tick();
  assert.equal(s.last("chat.cancel"), undefined);
  s.receive({ type: "chat.accepted", replyTo: send.id, turnId: "t" });
  assert.deepEqual(s.last("chat.cancel").payload, { chatSessionId: "c1", turnId: "t" });
  s.receive({ type: "chat.cancelled", replyTo: s.last("chat.cancel").id, chatSessionId: "c1", cancelled: "turn" });
  s.receive({ type: "chat.answer", replyTo: send.id, turnId: "t", runId: "r", status: "cancelled", text: "Stopped." });
  assert.deepEqual((await sending)[1]!.content, [{ kind: "text", text: "Stopped." }]);
});

test("a refused token (close 4401) signs out and fails pending requests; a drop reconnects on the next request", async () => {
  const { backend, connect, sockets, authLost } = setup();
  const pending = backend.list();
  const s = await connect();
  s.drop(1006);
  await assert.rejects(pending, (err) => err instanceof ChatRequestError && err.code === "DISCONNECTED");
  assert.deepEqual(authLost, []);

  const again = backend.list(); // opens a new socket
  const s2 = await connect();
  assert.equal(sockets.length, 2);
  s2.drop(4401);
  await assert.rejects(again, (err) => err instanceof ChatRequestError && err.code === "DISCONNECTED");
  assert.deepEqual(authLost, ["TOKEN_INVALID"]);
});

test("progress labels never include text from the server", () => {
  assert.equal(progressLabel({ type: "planned", steps: 0 }), "Writing the answer");
  assert.equal(progressLabel({ type: "step", index: 1, total: 3, state: "failed" }), "Step 2 of 3 failed");
  assert.equal(progressLabel({ type: "unknown", text: "secret" }), undefined);
});

test("account sign-in: signup (optional) → login → nonce → wallet signs → siwe", async () => {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetchStub = (async (url: string, init?: RequestInit) => {
    const path = url.replace("/api", "");
    calls.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path === "/auth/signup") return reply(201, { userId: "u1", username: "alice" });
    if (path === "/auth/login") return reply(200, { userId: "u1", loginToken: "lt" });
    if (path === "/auth/nonce") return reply(200, { nonce: "abcdefgh12345678", domain: "localhost:5173", chainIds: [11155111] });
    if (path === "/auth/siwe") return reply(200, { token: "T", expiresAt: 99, address: "0xabc", chainId: 11155111 });
    return reply(404, {});
  }) as typeof fetch;
  const signed: string[] = [];
  const session = await signInWithAccount({
    apiUrl: "/api", username: " alice ", password: "pw-12345678", createAccount: true,
    address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", chainId: 11155111,
    signMessage: async (m) => (signed.push(m), "0x1234"), origin: "http://localhost:5173", fetch: fetchStub,
  });
  assert.deepEqual(session, { token: "T", expiresAt: 99, address: "0xabc", chainId: 11155111 });
  assert.deepEqual(calls.map((c) => c.path), ["/auth/signup", "/auth/login", "/auth/nonce", "/auth/siwe"]);
  assert.deepEqual(calls[1]!.body, { username: "alice", password: "pw-12345678" });
  assert.equal(calls[3]!.body!["loginToken"], "lt");
  assert.match(signed[0]!, /localhost:5173 wants you to sign in/);
});

test("account sign-in: wrong password and unsupported network give readable errors; nothing is signed", async () => {
  const signed: string[] = [];
  const base = {
    apiUrl: "/api", username: "alice", password: "x", createAccount: false,
    address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const, chainId: 1,
    signMessage: async (m: string) => (signed.push(m), "0x1" as const), origin: "http://localhost:5173",
  };
  const denied = (async () => new Response(JSON.stringify({ code: "CREDENTIALS_INVALID" }), { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(signInWithAccount({ ...base, fetch: denied }), /Wrong username or password/);
  const wrongChain = (async (url: string) =>
    url.endsWith("/auth/nonce")
      ? new Response(JSON.stringify({ nonce: "abcdefgh12345678", domain: "d", chainIds: [11155111] }))
      : new Response(JSON.stringify({ loginToken: "lt" }))) as unknown as typeof fetch;
  await assert.rejects(signInWithAccount({ ...base, fetch: wrongChain }), /Switch your wallet/);
  assert.deepEqual(signed, []);
});

test("resumeWalletSession exchanges loginToken for a session without signing", async () => {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const fetchStub = (async (url: string, init?: RequestInit) => {
    const path = url.replace("/api", "");
    calls.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path === "/auth/resume") {
      return new Response(JSON.stringify({ token: "RESUMED", expiresAt: 12345, address: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8", chainId: 11155111 }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const session = await resumeWalletSession({
    apiUrl: "/api",
    loginToken: "lt-1",
    address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    chainId: 11155111,
    fetch: fetchStub,
  });
  assert.deepEqual(session, {
    token: "RESUMED",
    expiresAt: 12345,
    address: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
    chainId: 11155111,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, "/auth/resume");
  assert.equal(calls[0]!.body!["loginToken"], "lt-1");
});

test("resetPasswordWithWallet signs SIWE and posts to /auth/reset-password", async () => {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const fetchStub = (async (url: string, init?: RequestInit) => {
    const path = url.replace("/api", "");
    calls.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path === "/auth/nonce") return new Response(JSON.stringify({ nonce: "abcdefgh12345678", domain: "localhost:5173", chainIds: [11155111] }));
    if (path === "/auth/reset-password") return new Response(JSON.stringify({ userId: "u1", username: "alice" }), { status: 200 });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const signed: string[] = [];
  const result = await resetPasswordWithWallet({
    apiUrl: "/api",
    username: " alice ",
    newPassword: "new-password-456",
    address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    chainId: 11155111,
    signMessage: async (m) => (signed.push(m), "0x1234"),
    origin: "http://localhost:5173",
    fetch: fetchStub,
  });

  assert.deepEqual(result, { userId: "u1", username: "alice" });
  assert.deepEqual(calls.map((c) => c.path), ["/auth/nonce", "/auth/reset-password"]);
  assert.equal(calls[1]!.body!["username"], "alice");
  assert.equal(calls[1]!.body!["newPassword"], "new-password-456");
  assert.match(signed[0]!, /Reset password for your wallet assistant account/);
});

test("ticket verification resolves while a chat is still waiting on the same connection", async () => {
  const { chat, backend, connect, sockets } = setup();
  const sending = backend.send("c1", "long task", { signal: new AbortController().signal });
  const socket = await connect();
  const send = socket.last("chat.send");
  socket.receive({ type: "chat.accepted", replyTo: send.id, turnId: "t" });
  const verification = chat.verifyStep("ticket", 0);
  socket.receive({ type: "ticket.update", replyTo: socket.last("ticket.verify_step").id, ticketId: "ticket" });
  await verification;
  assert.equal(sockets.length, 1);
  socket.receive({ type: "chat.answer", replyTo: send.id, turnId: "t", text: "Done" });
  assert.deepEqual((await sending)[1]!.content, [{ kind: "text", text: "Done" }]);
});

test("closing the session rejects the active turn and ignores replies from the old socket", async () => {
  const { chat, backend, connect } = setup();
  const sending = backend.send("c1", "long task", { signal: new AbortController().signal });
  const socket = await connect();
  const send = socket.last("chat.send");
  socket.receive({ type: "chat.accepted", replyTo: send.id, turnId: "t" });
  chat.close();
  socket.receive({ type: "chat.answer", replyTo: send.id, turnId: "t", text: "Late answer" });
  await assert.rejects(sending, (error) => error instanceof ChatRequestError && error.code === "DELIVERY_UNKNOWN");
});

test("reconnecting never replays a sent prompt", async () => {
  const { backend, connect, sockets } = setup();
  const sending = backend.send("c1", "long task", { signal: new AbortController().signal });
  const first = await connect();
  first.receive({ type: "chat.accepted", replyTo: first.last("chat.send").id, turnId: "t" });
  first.drop();
  await assert.rejects(sending, (error) => error instanceof ChatRequestError && error.code === "DELIVERY_UNKNOWN");
  const history = backend.history!("c1");
  const second = await connect();
  assert.equal(sockets.length, 2);
  assert.equal(second.last("chat.send"), undefined);
  second.receive({ type: "chat.history.result", replyTo: second.last("chat.history").id, messages: [] });
  assert.deepEqual(await history, []);
});


test('reviewed previews and tickets stay scoped to their chat and are not replayed by workflow snapshots', async () => {
  const { chat, connect } = setup();
  const previews: string[][] = [];
  const tickets: string[][] = [];
  const backend = createLiveChatBackend(chat, undefined, {
    onSimulationReady: (id, chatId) => previews.push([id,chatId]),
    onTicketReady: (id, chatId) => tickets.push([id,chatId]),
  });
  const pending = backend.send('preview-chat','Prepare transfers',{signal:new AbortController().signal});
  const socket = await connect();
  const request = socket.last('chat.send');
  socket.receive({type:'chat.status',replyTo:'other-request',event:{type:'simulation_ready',simulationId:'wrong'}});
  socket.receive({type:'chat.status',replyTo:request.id,event:{type:'simulation_ready',simulationId:'sim-preview'}});
  socket.receive({type:'chat.status',replyTo:request.id,event:{type:'ticket_ready',ticketId:'ticket-preview'}});
  socket.receive({type:'chat.answer',replyTo:request.id,text:'Prepared'});
  await pending;

  const workflow = { workflowId: 'root', status: 'completed', updatedAt: 1, ticketIds: ['ticket-preview'], simulationIds: ['sim-preview'], executionMode: 'wallet' };
  for (let visit = 0; visit < 2; visit++) {
    const watching = backend.watchWorkflow!('preview-chat', () => {});
    socket.receive({ type: 'chat.workflow.update', chatSessionId: 'preview-chat', replyTo: socket.last('chat.workflow.subscribe').id, workflow });
    const stop = await watching;
    stop();
  }
  assert.deepEqual(previews,[['sim-preview','preview-chat']]);
  assert.deepEqual(tickets,[['ticket-preview','preview-chat']]);
  chat.close();
});

test('workflow snapshots deliver later tickets and questions independently of chat.send, with deduplicated replay', async () => {
  const tickets: string[] = []; let changes = 0;
  const { backend, connect, chat } = setup({ onTicketReady: (id) => tickets.push(id) });
  const watching = backend.watchWorkflow!('chat-id', () => { changes++; });
  const socket = await connect();
  const workflow = { workflowId: 'root', status: 'awaiting_execution', updatedAt: 1, ticketIds: ['first'], simulationIds: [], executionMode: 'wallet' };
  socket.receive({ type: 'chat.workflow.update', chatSessionId: 'chat-id', replyTo: socket.last('chat.workflow.subscribe').id, workflow });
  const stop = await watching;
  assert.deepEqual(tickets, ['first']);
  socket.receive({ type: 'chat.workflow.update', chatSessionId: 'other-chat', workflow: { ...workflow, updatedAt: 2, ticketIds: ['foreign'] } });
  socket.receive({ type: 'chat.workflow.update', chatSessionId: 'chat-id', workflow });
  assert.equal(changes, 1);
  socket.receive({ type: 'chat.workflow.update', chatSessionId: 'chat-id', workflow: { ...workflow, updatedAt: 2, ticketIds: ['first','second'] } });
  socket.receive({ type: 'chat.workflow.update', chatSessionId: 'chat-id', workflow: { ...workflow, updatedAt: 3, status: 'awaiting_user' } });
  assert.deepEqual(tickets, ['first','second']); assert.equal(changes, 3);
  stop(); await tick(); assert.ok(socket.last('chat.workflow.unsubscribe')); chat.close();
});

test('a clarification with multiple attachments preserves workflow metadata in the same chat.send payload', async () => {
  const { backend, connect, chat } = setup();
  const watching = backend.watchWorkflow!('chat-id', () => {});
  const socket = await connect();
  const workflowReply = { workflowId: 'root', subtaskId: 'pay', questionVersion: 2 };
  socket.receive({ type: 'chat.workflow.update', chatSessionId: 'chat-id', replyTo: socket.last('chat.workflow.subscribe').id,
    workflow: { ...workflowReply, activeSubtaskId: 'pay', status: 'awaiting_user', updatedAt: 1, ticketIds: [], simulationIds: [], executionMode: 'wallet' } });
  const stop = await watching;
  const uploadIds = ['first-upload', 'second-upload'];
  const sending = backend.send('chat-id', 'Use these details', { signal: new AbortController().signal, uploadIds });
  await tick();
  const request = socket.last('chat.send');
  assert.deepEqual(request.payload, { chatSessionId: 'chat-id', text: 'Use these details', executionMode: 'wallet', contractMode: false, uploadIds, workflowReply });
  socket.receive({ type: 'chat.answer', replyTo: request.id, text: 'The transfer is ready for wallet confirmation.' });
  assert.deepEqual((await sending)[1]!.content, [{ kind: 'text', text: 'The transfer is ready for wallet confirmation.' }]);
  stop(); chat.close();
});

test("chat.titled during a send reports the chat's new title before the answer ends it", async () => {
  const { backend, connect } = setup();
  const titles: string[] = [];
  const sending = backend.send("c1", "balance?", { signal: new AbortController().signal, onTitled: (t) => titles.push(t) });
  const s = await connect();
  const req = s.last("chat.send");
  for (const m of [
    { type: "chat.accepted", turnId: "t" },
    { type: "chat.titled", turnId: "t", chatSessionId: "c1", title: "Check ETH balance" },
    { type: "chat.answer", turnId: "t", runId: "r", status: "completed", text: "5 ETH" },
  ]) s.receive({ ...m, replyTo: req.id });
  await sending;
  assert.deepEqual(titles, ["Check ETH balance"]);
});

test('a contract generated in the turn reaches the reply, so its report card can render', async () => {
  const { backend, connect } = setup();
  const sending = backend.send('c1', 'make me an escrow', { signal: new AbortController().signal });
  const s = await connect();
  const req = s.last('chat.send');
  s.receive({ type: 'chat.accepted', turnId: 't', replyTo: req.id });
  s.receive({
    type: 'chat.answer', turnId: 't', runId: 'r', status: 'completed', replyTo: req.id,
    text: 'Your contract is ready.', contractArtifactId: 'ctr-5f1f08e5-d4ce-4171-ba76-dbb50f660450',
  });
  const [, reply] = await sending;
  assert.equal(reply!.contractArtifactId, 'ctr-5f1f08e5-d4ce-4171-ba76-dbb50f660450');
});

test('reopening a chat restores each report against the contract that reply produced', async () => {
  const { backend, connect } = setup();
  const loading = backend.history!('c1');
  const s = await connect();
  const req = s.last('chat.history');
  s.receive({
    type: 'chat.history.result', replyTo: req.id, chatSessionId: 'c1',
    messages: [
      { role: 'user', content: 'make a token', createdAt: 1, turnId: 't1' },
      { role: 'assistant', content: 'done', createdAt: 2, turnId: 't1', contractArtifactId: 'ctr-aaa' },
      { role: 'user', content: 'now an escrow', createdAt: 3, turnId: 't2' },
      { role: 'assistant', content: 'done', createdAt: 4, turnId: 't2', contractArtifactId: 'ctr-bbb' },
    ],
  });
  const messages = await loading;
  // Each reply keeps its OWN contract, not whichever was generated last.
  assert.equal(messages[1]!.contractArtifactId, 'ctr-aaa');
  assert.equal(messages[3]!.contractArtifactId, 'ctr-bbb');
});
