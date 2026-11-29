import { AutopayApiError, type AutopayReport, type AutopayStatus } from './api';

interface ReadApi {
  status(chainId: number): Promise<AutopayStatus>;
  results(chainId: number): Promise<AutopayReport[]>;
}

export interface AutopaySnapshot {
  readonly status: AutopayStatus;
  readonly results: AutopayReport[];
}

export async function readAutopay(api: ReadApi, chainId: number): Promise<AutopaySnapshot> {
  const status = await api.status(chainId);
  return { status, results: status.available === false ? [] : await api.results(chainId) };
}

/** Poll only an available feature. Requests never overlap, and old sessions cannot update the current panel. */
export function pollAutopay(
  api: ReadApi,
  chainId: number,
  onUpdate: (snapshot: AutopaySnapshot) => void,
  onError: (error: unknown) => void,
  intervalMs = 4_000,
): () => void {
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function refresh() {
    try {
      const snapshot = await readAutopay(api, chainId);
      if (!active) return;
      onUpdate(snapshot);
      if (snapshot.status.available === false) return;
    } catch (error) {
      if (!active) return;
      onError(error);
      // Also stop against older servers which did not mount disabled feature routes.
      if (error instanceof AutopayApiError && ['AUTOPAY_DISABLED', 'NOT_FOUND', 'HTTP_404', 'TOKEN_INVALID', 'TOKEN_EXPIRED', 'ACTOR_NOT_ALLOWED', 'HTTP_401', 'HTTP_403'].includes(error.code)) return;
    }
    if (active) timer = setTimeout(() => void refresh(), intervalMs);
  }
  void refresh();
  return () => { active = false; clearTimeout(timer); };
}
