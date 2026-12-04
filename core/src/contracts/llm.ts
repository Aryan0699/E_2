// llm.ts
// One small OpenAI-compatible JSON client for every contract-pipeline LLM call (intent judge, requirement
// extraction, test generation). Each call is a FRESH session: no history is shared between calls.
//
//   CONTRACT_LLM_BASE_URL  default OPENAI_BASE_URL, else https://api.openai.com/v1
//   CONTRACT_LLM_API_KEY   default OPENAI_API_KEY
//   CONTRACT_LLM_MODEL     default OPENAI_MODEL (same model as the agent unless set)
//   CONTRACT_LLM_API       chat_completions (default) or responses

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ModelCredential } from '../secrets/api-keys.js';

export interface JsonLlm {
  json<T = unknown>(system: string, user: string, options?: { temperature?: number }): Promise<T>;
}

export class LlmError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LlmError';
  }
}

/** Sampling parameters each (baseUrl, model) pair refused (e.g. a model that only accepts its default temperature). */
const unsupported = new Map<string, Set<string>>();

/**
 * The signed-in user's own model key (Settings → API keys) for calls made inside `withModelCredential`, or from the
 * process-wide resolver (the tool server reads the caller per call). Null/absent: the server's env key.
 */
const credentialScope = new AsyncLocalStorage<ModelCredential | null>();
let defaultResolver: (() => ModelCredential | null | undefined) | undefined;

export function withModelCredential<T>(credential: ModelCredential | null, fn: () => T): T {
  return credentialScope.run(credential, fn);
}

export function setModelCredentialResolver(resolver: (() => ModelCredential | null | undefined) | undefined): void {
  defaultResolver = resolver;
}

/** The model credential in effect for the current call (the user's own, else null = server env). */
export function currentCredential(): ModelCredential | null {
  const scoped = credentialScope.getStore();
  if (scoped !== undefined) return scoped;
  try { return defaultResolver?.() ?? null; } catch { return null; }
}

/** Same default the chat agent uses (agents/openai-sdk OPENAI_MODEL). */
const DEFAULT_USER_MODEL = process.env['OPENAI_MODEL'] || 'gpt-5-mini';

export function llmFromEnv(env: NodeJS.ProcessEnv = process.env): JsonLlm {
  const serverBaseUrl = (env['CONTRACT_LLM_BASE_URL'] || env['OPENAI_BASE_URL'] || 'https://api.openai.com/v1').replace(/\/$/, '');
  const serverKey = env['CONTRACT_LLM_API_KEY'] || env['OPENAI_API_KEY'] || '';
  const serverModel = env['CONTRACT_LLM_MODEL'] || env['OPENAI_MODEL'] || '';
  const timeoutMs = Number(env['CONTRACT_LLM_TIMEOUT_MS'] || 60_000);
  return {
    async json<T>(system: string, user: string, options: { temperature?: number } = {}): Promise<T> {
      const own = currentCredential();
      const apiKey = own?.apiKey ?? serverKey;
      const baseUrl = own ? (own.baseURL ?? 'https://api.openai.com/v1') : serverBaseUrl;
      // A user key without a model name uses OpenAI's default model (a custom endpoint always has one saved).
      const model = own?.model ?? (own && !own.baseURL ? DEFAULT_USER_MODEL : serverModel);
      const completionApi = own?.api ?? (env['CONTRACT_LLM_API'] === 'responses' ? 'responses' : 'chat_completions');
      if (!apiKey || !model) throw new LlmError('No model key is set up yet. Add your OpenAI (or compatible) key in Settings → API keys.');
      const cacheKey = `${baseUrl}|${model}|${completionApi}`;
      const unsupportedForModel = unsupported.get(cacheKey) ?? new Set<string>();
      unsupported.set(cacheKey, unsupportedForModel);
      let lastError: unknown;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const response = await fetch(`${baseUrl}/${completionApi === 'responses' ? 'responses' : 'chat/completions'}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(timeoutMs),
            body: JSON.stringify({ model,
              // Some models only accept their default temperature: omitted once refused.
              ...(unsupportedForModel.has('temperature') ? {} : { temperature: options.temperature ?? 0 }),
              ...(completionApi === 'responses'
                ? { instructions: system,
                    // Responses JSON mode requires "json" in input messages, even when instructions mention it.
                    input: [{ role: 'developer', content: 'Return a valid JSON object.' }, { role: 'user', content: user }],
                    text: { format: { type: 'json_object' } } }
                : { response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
            }),
          });
          if (response.status === 429 || response.status >= 500) throw new LlmError(`LLM HTTP ${response.status}`);
          if (!response.ok) {
            const detail = await response.json().catch(() => null) as { error?: { message?: string; param?: string } } | null;
            const param = detail?.error?.param;
            // The provider refused an optional sampling parameter: drop it for this process and retry at once.
            if (response.status === 400 && (param === 'temperature' || param === 'top_p') && !unsupportedForModel.has(param)) {
              unsupportedForModel.add(param);
              attempt -= 1;
              continue;
            }
            throw new LlmError(`LLM HTTP ${response.status}: ${String(detail?.error?.message ?? '').slice(0, 300)}`); // not retried
          }
          const body = await response.json() as { choices?: { message?: { content?: string } }[]; output?: { content?: { type?: string; text?: string }[] }[] };
          const text = completionApi === 'responses'
            ? body.output?.flatMap((item) => item.content ?? []).filter((item) => item.type === 'output_text').map((item) => item.text ?? '').join('') ?? ''
            : body.choices?.[0]?.message?.content ?? '';
          return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')) as T;
        } catch (error) {
          lastError = error;
          const retryable = error instanceof LlmError ? /HTTP (429|5\d\d)/.test(error.message) : true;
          if (!retryable || attempt === 3) break;
          await new Promise((r) => setTimeout(r, 1000 * attempt * attempt));
        }
      }
      throw new LlmError(`The LLM call failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`, { cause: lastError });
    },
  };
}
