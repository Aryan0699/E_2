const started = new Set<string>();

/** A newly announced ticket may open wallet confirmations once; reconnects/renders never replay them. */
export function claimAutomaticStart(ticketId: string): boolean {
  const key = `execution:auto-start:${ticketId}`;
  if (started.has(key)) return false;
  try {
    if (typeof window !== 'undefined') {
      if (window.sessionStorage.getItem(key)) return false;
      window.sessionStorage.setItem(key, 'started');
    }
  } catch { /* The in-memory claim still protects this page when browser storage is unavailable. */ }
  started.add(key);
  return true;
}
