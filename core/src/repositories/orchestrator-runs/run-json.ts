/**
 * JSON ⇄ string for the orchestrator_runs JSON columns.
 *
 * toJsonString handles what plain JSON.stringify cannot store safely:
 *   - bigint → decimal string
 *   - Error  → { name, code?, stage? } only. Messages and causes are dropped: they can hold RPC URLs with API keys
 *              or text a token contract chose.
 *   - undefined fields are dropped; a top-level undefined becomes null.
 * fromJsonString parses and fails with a RunJsonError instead of a bare SyntaxError.
 */

/** Largest JSON text stored in one column (characters). */
export const MAX_RUN_JSON_LENGTH = 1_000_000;

export class RunJsonError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RunJsonError';
  }
}

export function toJsonString(value: unknown): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value ?? null, (_key, item: unknown) => {
      if (typeof item === 'bigint') return item.toString();
      if (item instanceof Error) return errorSummary(item);
      return item;
    });
  } catch (cause) {
    throw new RunJsonError('The value cannot be stored as JSON.', { cause });
  }
  if (text === undefined) throw new RunJsonError('The value cannot be stored as JSON.');
  if (text.length > MAX_RUN_JSON_LENGTH) {
    throw new RunJsonError(`The JSON is longer than ${MAX_RUN_JSON_LENGTH} characters.`);
  }
  return text;
}

export function fromJsonString<T = unknown>(text: string): T {
  if (typeof text !== 'string') throw new RunJsonError('Stored JSON must be a string.');
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw new RunJsonError('Stored JSON is not valid.', { cause });
  }
}

function errorSummary(error: Error): Record<string, unknown> {
  const fields = error as Error & { code?: unknown; stage?: unknown };
  return {
    name: error.name,
    ...(typeof fields.code === 'string' ? { code: fields.code } : {}),
    ...(typeof fields.stage === 'string' ? { stage: fields.stage } : {}),
  };
}
