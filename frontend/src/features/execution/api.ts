import type { ApiResult, Hex, SwapContinuationResult } from './types.js';

export interface ExecutionApiOptions {
  /** e.g. "/api/execution" (same origin, proxied in dev) or "https://api.example.com/execution". */
  readonly baseUrl: string;
  /** Headers per request: `authorization: Bearer <token>` from sign-in. */
  readonly headers?: () => Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
}

/** The request never got an HTTP answer (offline, server down). Safe to retry: every call is idempotent. */
export class ExecutionApiNetworkError extends Error {
  constructor(cause: unknown) {
    super('execution API unreachable', { cause });
    this.name = 'ExecutionApiNetworkError';
  }
}

export interface ExecutionApi {
  getTicket(ticketId: string): Promise<ApiResult>;
  approve(ticketId: string, intentHash: Hex): Promise<ApiResult>;
  /** Reports the hash of step `stepIndex`. Answers at once (202); the result arrives as a ticket update. */
  submitStep(ticketId: string, stepIndex: number, txHash: Hex): Promise<ApiResult>;
  reject(ticketId: string, reasonCode?: string): Promise<ApiResult>;
  continueSwap?(ticketId: string): Promise<SwapContinuationResult>;
  headers(): Readonly<Record<string, string>>;
}

export function createExecutionApi(options: ExecutionApiOptions): ExecutionApi {
  const base = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const headers = () => options.headers?.() ?? {};
  const ticketPath = (ticketId: string) => `${base}/tickets/${encodeURIComponent(ticketId)}`;

  async function call(method: 'GET' | 'POST', url: string, body?: unknown): Promise<ApiResult> {
    let response: Response;
    try {
      response = await doFetch(url, {
        method,
        credentials: 'include',
        headers: {
          accept: 'application/json',
          ...headers(),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ExecutionApiNetworkError(error);
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object' && 'ok' in parsed) return parsed as ApiResult;
    return { ok: false, code: response.ok ? 'invalid_response' : `http_${response.status}`, retryable: response.status >= 500 };
  }

  return {
    async continueSwap(ticketId) {
      let response: Response;
      try {
        response = await doFetch(`${ticketPath(ticketId)}/continue-swap`, {
          method: 'POST', credentials: 'include',
          headers: { ...headers(), 'content-type': 'application/json' },
          body: '{}',
        });
      } catch (error) {
        throw new ExecutionApiNetworkError(error);
      }
      const result = await response.json();
      if (!response.ok || !['ready', 'preparing', 'failed'].includes(result.status)) {
        throw new Error(result.message ?? 'Could not prepare the swap. Check Activity before retrying.');
      }
      return result as SwapContinuationResult;
    },
    getTicket: (ticketId) => call('GET', ticketPath(ticketId)),
    approve: (ticketId, intentHash) => call('POST', `${ticketPath(ticketId)}/approve`, { intentHash }),
    submitStep: (ticketId, stepIndex, txHash) => call('POST', `${ticketPath(ticketId)}/steps/${stepIndex}`, { txHash }),
    reject: (ticketId, reasonCode) =>
      call('POST', `${ticketPath(ticketId)}/reject`, reasonCode === undefined ? {} : { reasonCode }),
    headers,
  };
}
