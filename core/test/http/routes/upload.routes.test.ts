import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { uploadRoutes } from '../../../src/http/routes/upload.routes.js';
import type { UploadStore } from '../../../src/http/services/upload-store.js';
import { bearer, fakeAuth, serve, type Served } from './_helpers.js';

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
