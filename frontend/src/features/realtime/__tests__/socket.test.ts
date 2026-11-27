import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";

import { openTicketStream, watchSubmittedSteps } from "../../execution/useTicket";
import type { TicketStatus, TicketUpdate } from "../../execution/types";
import { RealtimeClient, type SocketLike } from "../socket";

/** What the client sent: the envelope { id, type, payload }. */
interface Sent {
  readonly id: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

/** A scripted WebSocket: the test opens it, feeds it server messages and closes it. */
class FakeSocket implements SocketLike {
  readyState = 0;
  readonly sent: Sent[] = [];
  closedWith: number | undefined;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data) as Sent);
  }
  close(code = 1000) {
    this.closedWith = code;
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
    return [...this.sent].reverse().find((message) => message["type"] === type);
  }
}

function update(ticketId: string, status: TicketStatus, executedSteps = 0): TicketUpdate {
  return { ticket: { id: ticketId, status, executedSteps } as TicketUpdate["ticket"], steps: [] };
}

let sockets: FakeSocket[];
let authLost: string[];
let token: string | undefined;
let client: RealtimeClient;

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  authLost = [];
  token = "tok";
  client = new RealtimeClient({
    url: "ws://api/ws",
    getToken: () => token,
    onAuthLost: (code) => authLost.push(code),
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    retryMs: 100,
    maxRetryMs: 400,
  });
});

afterEach(() => {
  client.close();
  vi.useRealTimers();
});

/** Opens the newest socket and answers its auth. */
function signIn(socket = sockets.at(-1)!) {
  socket.open();
  const auth = socket.last("auth")!;
  assert.deepEqual(auth["payload"], { token: "tok" });
  socket.receive({ type: "auth.ok", replyTo: auth["id"] });
}

test("submitted steps verify outside review, back off, and resume from a reconnect snapshot", async () => {
  const stop = watchSubmittedSteps(client);
  const socket = sockets[0]!;
  signIn(socket);
  assert.ok(socket.last("ticket.watch_submitted"));
  const steps = [{ ticketId: "t1", stepIndex: 1 }];
  socket.receive({ type: "ticket.submitted", steps });
  const first = socket.last("ticket.verify_step")!;
  assert.deepEqual(first.payload, steps[0]);
  socket.receive({ type: "ticket.submitted", ticketId: "t1", steps });
  await vi.advanceTimersByTimeAsync(5_000);
  assert.equal(socket.last("ticket.verify_step")?.id, first.id);

  // The reply can be a pending snapshot without a separate ticket event.
  socket.receive({ type: "ticket.update", replyTo: first.id, ticketId: "t1", update: update("t1", "executing") });
  await vi.advanceTimersByTimeAsync(999);
  assert.equal(socket.last("ticket.verify_step")?.id, first.id);
  await vi.advanceTimersByTimeAsync(1);
  const second = socket.last("ticket.verify_step")!;
  assert.notEqual(second.id, first.id);
  socket.receive({ type: "ticket.update", replyTo: second.id, ticketId: "t1", update: update("t1", "executing") });
  await vi.advanceTimersByTimeAsync(1_999);
  assert.equal(socket.last("ticket.verify_step")?.id, second.id);
  socket.drop();
  await vi.advanceTimersByTimeAsync(100);
  const reconnected = sockets[1]!;
  signIn(reconnected);
  assert.ok(reconnected.last("ticket.watch_submitted"));
  reconnected.receive({ type: "ticket.submitted", steps });
  const resumed = reconnected.last("ticket.verify_step")!;
  assert.deepEqual(resumed.payload, steps[0]);
  reconnected.receive({ type: "ticket.submitted", ticketId: "t1", steps: [] });
  reconnected.receive({ type: "ticket.update", replyTo: resumed.id, ticketId: "t1", update: update("t1", "succeeded") });
  await vi.advanceTimersByTimeAsync(30_000);
  assert.equal(reconnected.last("ticket.verify_step")?.id, resumed.id);
  assert.equal(socket.last("ticket.verify_step")?.id, second.id);
  stop();
});

test("authenticates first, then subscribes; updates reach the subscriber", () => {
  const seen: TicketUpdate[] = [];
  const connected: boolean[] = [];
  client.onConnection((value) => connected.push(value));
  client.subscribeTicket("t1", { onUpdate: (u) => seen.push(u), onError: () => assert.fail("no error expected") });
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0]!.url, "ws://api/ws");
  sockets[0]!.open();
  assert.equal(sockets[0]!.sent[0]!["type"], "auth", "auth is the first message");
  assert.equal(sockets[0]!.last("ticket.subscribe"), undefined, "nothing else before auth.ok");
  sockets[0]!.receive({ type: "auth.ok", replyTo: sockets[0]!.sent[0]!["id"] });
  const subscribe = sockets[0]!.last("ticket.subscribe")!;
  assert.deepEqual(subscribe["payload"], { ticketId: "t1" });

  sockets[0]!.receive({ type: "ticket.update", replyTo: subscribe["id"], ticketId: "t1", update: update("t1", "awaiting_approval") });
  sockets[0]!.receive({ type: "ticket.update", ticketId: "t1", update: update("t1", "approved") });
  sockets[0]!.receive({ type: "ticket.update", ticketId: "other", update: update("other", "approved") });
  assert.deepEqual(seen.map((u) => u.ticket.status), ["awaiting_approval", "approved"]);
  assert.deepEqual(connected, [false, true]);
});

test("after a drop it reconnects with backoff, signs in again and subscribes again", () => {
  const seen: string[] = [];
  client.subscribeTicket("t1", { onUpdate: (u) => seen.push(u.ticket.status), onError: () => undefined });
  signIn();
  sockets[0]!.drop();
  assert.equal(client.connected, false);
  vi.advanceTimersByTime(99);
  assert.equal(sockets.length, 1, "waits before reconnecting");
  vi.advanceTimersByTime(1);
  assert.equal(sockets.length, 2);
  signIn(sockets[1]);
  assert.deepEqual(sockets[1]!.last("ticket.subscribe")!["payload"], { ticketId: "t1" });
  sockets[1]!.receive({ type: "ticket.update", ticketId: "t1", update: update("t1", "executing", 1) });
  assert.deepEqual(seen, ["executing"]);

  // Drops in a row back off (100 → 200 …); a successful sign-in resets it.
  sockets[1]!.drop();
  vi.advanceTimersByTime(100);
  assert.equal(sockets.length, 3);
  sockets[2]!.drop();
  vi.advanceTimersByTime(100);
  assert.equal(sockets.length, 3, "second consecutive drop waits longer");
  vi.advanceTimersByTime(100);
  assert.equal(sockets.length, 4);
});

test("a ticket in a final state is not subscribed again after a reconnect", () => {
  client.subscribeTicket("done", { onUpdate: () => undefined, onError: () => undefined });
  client.subscribeTicket("live", { onUpdate: () => undefined, onError: () => undefined });
  signIn();
  sockets[0]!.receive({ type: "ticket.update", ticketId: "done", update: update("done", "succeeded", 2) });
  sockets[0]!.drop();
  vi.advanceTimersByTime(100);
  signIn(sockets[1]);
  const again = sockets[1]!.sent.filter((m) => m["type"] === "ticket.subscribe").map((m) => m["payload"]["ticketId"]);
  assert.deepEqual(again, ["live"]);
});

test("a refused subscription reports its code and stops; the socket stays for others", () => {
  const errors: string[] = [];
  const refused: number[] = [];
  client.subscribeTicket("missing", { onUpdate: () => assert.fail("no update"), onError: (code) => errors.push(code) });
  openTicketStream({ client, ticketId: "missing2", onUpdate: () => undefined, onRefused: (status) => refused.push(status) });
  signIn();
  for (const subscribe of sockets[0]!.sent.filter((m) => m["type"] === "ticket.subscribe")) {
    sockets[0]!.receive({ type: "error", replyTo: subscribe["id"], code: "TICKET_NOT_FOUND", message: "x" });
  }
  assert.deepEqual(errors, ["TICKET_NOT_FOUND"]);
  assert.deepEqual(refused, [404]);
  assert.equal(sockets[0]!.closedWith, undefined);
});

test("a refused token ends the session: no reconnect, the app is told to sign in again", () => {
  client.subscribeTicket("t1", { onUpdate: () => undefined, onError: () => undefined });
  signIn();
  sockets[0]!.drop(4401);
  vi.advanceTimersByTime(10_000);
  assert.equal(sockets.length, 1, "no reconnect with a refused token");
  assert.deepEqual(authLost, ["TOKEN_INVALID"]);
});

test("without a token nothing is opened", () => {
  token = undefined;
  client.subscribeTicket("t1", { onUpdate: () => undefined, onError: () => undefined });
  assert.equal(sockets.length, 0);
  assert.deepEqual(authLost, ["NOT_AUTHENTICATED"]);
});

test("the last unsubscribe tells the server and closes the socket; no reconnect after", () => {
  const stop = client.subscribeTicket("t1", { onUpdate: () => undefined, onError: () => undefined });
  const stream = openTicketStream({ client, ticketId: "t2", onUpdate: () => undefined });
  signIn();
  stop();
  assert.deepEqual(sockets[0]!.last("ticket.unsubscribe")!["payload"], { ticketId: "t1" });
  assert.equal(sockets[0]!.closedWith, undefined, "still following t2");
  stream.close();
  assert.deepEqual(sockets[0]!.last("ticket.unsubscribe")!["payload"], { ticketId: "t2" });
  assert.equal(sockets[0]!.closedWith, 1000);
  vi.advanceTimersByTime(10_000);
  assert.equal(sockets.length, 1);
});
