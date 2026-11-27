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

const upload = (body: BodyInit) =>
  fetch(srv.url('/'), {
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
    assert.throws(() => store.take(uploadId, 'other-user', chatId), { code: 'UPLOAD_NOT_FOUND' });
    assert.throws(() => store.take(uploadId, session.userId, otherChatId), { code: 'UPLOAD_NOT_FOUND' });
    assert.equal(store.take(uploadId, session.userId, chatId).mimeType, 'application/pdf');
    assert.throws(() => store.take(uploadId, session.userId, chatId), { code: 'UPLOAD_NOT_FOUND' });
  } finally {
    await scoped.close();
  }
});
