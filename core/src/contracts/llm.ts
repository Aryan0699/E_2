// llm.ts
// One small OpenAI-compatible JSON client for every contract-pipeline LLM call (intent judge, requirement
// extraction, test generation). Each call is a FRESH session: no history is shared between calls.
//
//   CONTRACT_LLM_BASE_URL  default OPENAI_BASE_URL, else https://api.openai.com/v1
//   CONTRACT_LLM_API_KEY   default OPENAI_API_KEY
//   CONTRACT_LLM_MODEL     default OPENAI_MODEL (same model as the agent unless set)

export interface JsonLlm {
  json<T = unknown>(system: string, user: string, options?: { temperature?: number }): Promise<T>;
}

export class LlmError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LlmError';
  }
}

/** Sampling parameters the provider refused (e.g. a model that only accepts its default temperature). */
const unsupported = new Set<string>();

export function llmFromEnv(env: NodeJS.ProcessEnv = process.env): JsonLlm {
  const baseUrl = (env['CONTRACT_LLM_BASE_URL'] || env['OPENAI_BASE_URL'] || 'https://api.openai.com/v1').replace(/\/$/, '');
  const apiKey = env['CONTRACT_LLM_API_KEY'] || env['OPENAI_API_KEY'] || '';
  const model = env['CONTRACT_LLM_MODEL'] || env['OPENAI_MODEL'] || '';
  const timeoutMs = Number(env['CONTRACT_LLM_TIMEOUT_MS'] || 60_000);
  return {
    async json<T>(system: string, user: string, options: { temperature?: number } = {}): Promise<T> {
      if (!apiKey || !model) throw new LlmError('CONTRACT_LLM_API_KEY/CONTRACT_LLM_MODEL (or OPENAI_*) are not set');
      let lastError: unknown;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const response = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(timeoutMs),
            body: JSON.stringify({
              model,
              // Some models (e.g. reasoning models) only accept their default temperature: omitted once refused.
              ...(unsupported.has('temperature') ? {} : { temperature: options.temperature ?? 0 }),
              response_format: { type: 'json_object' },
              messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
            }),
          });
          if (response.status === 429 || response.status >= 500) throw new LlmError(`LLM HTTP ${response.status}`);
          if (!response.ok) {
            const detail = await response.json().catch(() => null) as { error?: { message?: string; param?: string } } | null;
            const param = detail?.error?.param;
            // The provider refused an optional sampling parameter: drop it for this process and retry at once.
            if (response.status === 400 && (param === 'temperature' || param === 'top_p') && !unsupported.has(param)) {
              unsupported.add(param);
              attempt -= 1;
              continue;
            }
            throw new LlmError(`LLM HTTP ${response.status}: ${String(detail?.error?.message ?? '').slice(0, 300)}`); // not retried
          }
          const body = await response.json() as { choices?: { message?: { content?: string } }[] };
          const text = body.choices?.[0]?.message?.content ?? '';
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
