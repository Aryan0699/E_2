import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ragClientFromEnv } from '../../../src/contracts/rag.js';
import { withModelCredential } from '../../../src/contracts/llm.js';

test('RAG submission forwards the saved model key, endpoint, model and selected protocol', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  for (const api of ['responses', 'chat_completions'] as const) {
    let headers: Headers | undefined;
    globalThis.fetch = (async (_url, init) => {
      headers = new Headers(init?.headers);
      return Response.json({ status: 'queued' });
    }) as typeof fetch;
    const rag = ragClientFromEnv({ RAG_SERVICE_TOKEN: 'test-internal-token' })!;
    await withModelCredential({ apiKey: 'test-saved-key', baseURL: 'https://model.example/v1', model: 'my-model', api },
      () => rag.submit({ job_id: 'job-test' }));
    assert.equal(headers!.get('x-model-key'), 'test-saved-key');
    assert.equal(headers!.get('x-model-api'), api);
    assert.equal(headers!.get('x-model-base-url'), 'https://model.example/v1');
    assert.equal(headers!.get('x-model-name'), 'my-model');
  }
});
