import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { uploadRoutes } from '../../../src/http/routes/upload.routes.js';
import { HttpError } from '../../../src/http/errors.js';
import { UploadStore } from '../../../src/http/services/upload-store.js';
import { bearer, fakeAuth, serve, session, type Served } from './_helpers.js';

const uploads = {
  put: (_u: string, mimeType: string, data: Buffer) => ({ uploadId: 'up-1', mimeType, data, expiresAt: 0 }),
} as unknown as UploadStore;
let srv: Served;

before(async () => {
  srv = await serve('/chat/uploads', uploadRoutes({ auth: fakeAuth(), uploads }));
});
after(() => srv.close());

const upload = (body: BodyInit, query = '') =>
  fetch(srv.url(`/${query}`), {
    method: 'POST',
    headers: { ...bearer(), 'Content-Type': 'application/octet-stream' },
    body,
  });

test('PNG bytes → 201 image/png', async () => {
  const res = await upload(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
  assert.equal(res.status, 201);
  assert.equal((await res.json()).mimeType, 'image/png');
});

test('PDF bytes → 201', async () => {
  assert.equal((await upload('%PDF-1.7 ...')).status, 201);
});

test('TXT, MD, and valid JSON files → 201; invalid JSON or binary TXT → 415', async () => {
  const txt = await upload('hello world', '?filename=notes.txt');
  assert.equal(txt.status, 201);
  assert.equal((await txt.json()).mimeType, 'text/plain');

  const md = await upload('# Heading\n\nBody', '?filename=readme.md');
  assert.equal(md.status, 201);
  assert.equal((await md.json()).mimeType, 'text/markdown');

  const json = await upload('{"ok":true}', '?filename=data.json');
  assert.equal(json.status, 201);
  assert.equal((await json.json()).mimeType, 'application/json');

  assert.equal((await upload('{bad json', '?filename=data.json')).status, 415);
  assert.equal((await upload(new Uint8Array([0x00, 0x61]), '?filename=bad.txt')).status, 415);
  assert.equal((await upload(new Uint8Array([0xff, 0xfe]), '?filename=bad.md')).status, 415);
});

test('unknown bytes → 415', async () => {
  assert.equal((await upload('hello')).status, 415);
});

test('empty body → 400', async () => {
  assert.equal((await upload('')).status, 400);
});

test('no token → 401', async () => {
  assert.equal((await fetch(srv.url('/'), { method: 'POST', body: 'x' })).status, 401);
});

test('chat-scoped uploads require ownership and can only be consumed in that chat', async () => {
  const chatId = '11111111-1111-4111-8111-111111111111';
  const otherChatId = '22222222-2222-4222-8222-222222222222';
  const store = new UploadStore();
  const scoped = await serve('/chat/uploads', uploadRoutes({
    auth: fakeAuth(),
    uploads: store,
    assertChatOwner(id, userId) {
      if (id !== chatId || userId !== session.userId) throw new HttpError(404, 'CHAT_NOT_FOUND');
    },
  }));
  try {
    const post = (query: string) => fetch(scoped.url(query), {
      method: 'POST',
      headers: { ...bearer(), 'Content-Type': 'application/octet-stream' },
      body: '%PDF-1.7',
    });
    assert.equal((await post('')).status, 400);
    assert.equal((await post(`?chatSessionId=${otherChatId}`)).status, 404);
    const res = await post(`?chatSessionId=${chatId}`);
    assert.equal(res.status, 201);
    const { uploadId } = await res.json() as { uploadId: string };
    const capacity = (chat: string) => fetch(scoped.url(`/capacity?chatSessionId=${chat}`), { headers: bearer() });
    assert.equal((await (await capacity(chatId)).json() as { remaining: number }).remaining, 9);
    assert.equal((await capacity(otherChatId)).status, 404);
    const pending = await post(`?chatSessionId=${chatId}`);
    const pendingId = (await pending.json() as { uploadId: string }).uploadId;
    assert.equal((await (await capacity(chatId)).json() as { remaining: number }).remaining, 8);
    assert.equal((await fetch(scoped.url(`/${pendingId}?chatSessionId=${otherChatId}`), {
      method: 'DELETE', headers: bearer(),
    })).status, 404);
    assert.equal((await fetch(scoped.url(`/${pendingId}?chatSessionId=${chatId}`), {
      method: 'DELETE', headers: bearer(),
    })).status, 204);
    assert.equal((await (await capacity(chatId)).json() as { remaining: number }).remaining, 9);
    assert.throws(() => store.take(uploadId, 'other-user', chatId), { code: 'UPLOAD_NOT_FOUND' });
    assert.throws(() => store.take(uploadId, session.userId, otherChatId), { code: 'UPLOAD_NOT_FOUND' });
    assert.equal(store.take(uploadId, session.userId, chatId).mimeType, 'application/pdf');
    assert.throws(() => store.take(uploadId, session.userId, chatId), { code: 'UPLOAD_NOT_FOUND' });
  } finally {
    await scoped.close();
  }
});

test('UploadStore enforces 10 per-session, 4 per-prompt, and 10 MB total per-prompt limits', () => {
  let now = 1_000;
  const store = new UploadStore({ now: () => now });
  const chatA = '11111111-1111-4111-8111-111111111111';
  const chatB = '22222222-2222-4222-8222-222222222222';

  // 4 per prompt max
  const five = Array.from({ length: 5 }, () => store.put(session.userId, 'application/pdf', Buffer.from('%PDF-1.7'), chatA).uploadId);
  assert.throws(() => store.takeMany(five, session.userId, chatA), { code: 'TOO_MANY_ATTACHMENTS' });

  // Consuming 4 works; 5th can be taken in next prompt
  assert.equal(store.takeMany(five.slice(0, 4), session.userId, chatA).length, 4);
  assert.equal(store.takeMany([five[4]!], session.userId, chatA).length, 1);

  // 5 more -> total 10 in chatA; 11th in chatA fails, while chatB still works
  for (let i = 0; i < 5; i += 1) {
    store.put(session.userId, 'application/pdf', Buffer.from('%PDF-1.7'), chatA);
  }
  assert.throws(() => store.put(session.userId, 'application/pdf', Buffer.from('%PDF-1.7'), chatA), {
    code: 'SESSION_ATTACHMENT_LIMIT',
  });
  assert.ok(store.put(session.userId, 'application/pdf', Buffer.from('%PDF-1.7'), chatB).uploadId);

  // 10 MB combined per prompt limit (does not consume uploads on failure)
  const chunk = Buffer.alloc(4 * 1024 * 1024, 1);
  const bigIds = [
    store.put(session.userId, 'application/pdf', chunk, chatB).uploadId,
    store.put(session.userId, 'application/pdf', chunk, chatB).uploadId,
    store.put(session.userId, 'application/pdf', chunk, chatB).uploadId,
  ];
  assert.throws(() => store.takeMany(bigIds, session.userId, chatB), { code: 'ATTACHMENTS_TOO_LARGE' });
  // 2 of them (8 MB) still succeed because failure was atomic
  assert.equal(store.takeMany(bigIds.slice(0, 2), session.userId, chatB).length, 2);

  // Expired unused uploads release their session slot
  now += 20 * 60_000;
  assert.ok(store.put(session.userId, 'application/pdf', Buffer.from('%PDF-1.7'), chatA).uploadId);
});

test('pending upload limits span chats, release byte capacity, and do not consume session slots on rejection', () => {
  let now = 1_000;
  const store = new UploadStore({ maxPerUser: 2, maxTotalBytes: 6, now: () => now });
  const data = Buffer.alloc(3);
  const first = store.put('u1', 'application/pdf', data, 'chat-a');
  const second = store.put('u1', 'application/pdf', data, 'chat-b');
  assert.throws(() => store.put('u1', 'application/pdf', data, 'chat-c'), { code: 'TOO_MANY_UPLOADS' });
  assert.equal(store.remaining('chat-c'), 10);
  assert.throws(() => store.put('u2', 'application/pdf', data, 'chat-c'), { code: 'UPLOAD_CAPACITY' });
  assert.equal(store.remaining('chat-c'), 10);
  store.takeMany([first.uploadId], 'u1', 'chat-a');
  const next = store.put('u2', 'application/pdf', data, 'chat-c');
  store.discard(second.uploadId, 'u1', 'chat-b');
  store.discard(next.uploadId, 'u2', 'chat-c');
  store.put('u3', 'application/pdf', Buffer.alloc(6), 'chat-d');
  now += 20 * 60_000;
  assert.ok(store.put('u4', 'application/pdf', Buffer.alloc(6), 'chat-e').uploadId);
});

test('a failed three-file attempt after eight releases its two pending uploads for a two-file retry', () => {
  const store = new UploadStore();
  const chat = '11111111-1111-4111-8111-111111111111';
  const data = Buffer.from('%PDF-1.7');
  const eight = Array.from({ length: 8 }, () => store.put(session.userId, 'application/pdf', data, chat).uploadId);
  store.takeMany(eight.slice(0, 4), session.userId, chat);
  store.takeMany(eight.slice(4), session.userId, chat);
  assert.equal(store.remaining(chat), 2);

  const partial = [store.put(session.userId, 'application/pdf', data, chat).uploadId,
    store.put(session.userId, 'application/pdf', data, chat).uploadId];
  assert.throws(() => store.put(session.userId, 'application/pdf', data, chat), { code: 'SESSION_ATTACHMENT_LIMIT' });
  for (const id of partial) store.discard(id, session.userId, chat);
  assert.equal(store.remaining(chat), 2);
  const retry = [store.put(session.userId, 'application/pdf', data, chat).uploadId,
    store.put(session.userId, 'application/pdf', data, chat).uploadId];
  assert.equal(store.takeMany(retry, session.userId, chat).length, 2);
  assert.equal(store.remaining(chat), 0);
});
