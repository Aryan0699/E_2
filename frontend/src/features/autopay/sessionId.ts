// The autopay session id: the only thing that lets the server unlock the autopay wallet. Kept for this browser tab
// only (sessionStorage is cleared when the tab closes) and sent only with explicitly opted-in chat requests, never inside the text, so
// the assistant never sees it.

const KEY = "autopay.sessionId";
const PATTERN = /^aps_[A-Za-z0-9_-]{43}$/;
const listeners = new Set<(id: string | undefined) => void>();

export function getAutopaySessionId(): string | undefined {
  try {
    const value = sessionStorage.getItem(KEY) ?? undefined;
    return value && PATTERN.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function setAutopaySessionId(id: string | undefined): void {
  try {
    if (id && PATTERN.test(id)) sessionStorage.setItem(KEY, id);
    else sessionStorage.removeItem(KEY);
  } catch {
    // Storage blocked: the id must be pasted again after a reload.
  }
  for (const listener of listeners) listener(getAutopaySessionId());
}

export function isAutopaySessionId(value: string): boolean {
  return PATTERN.test(value.trim());
}

export function onAutopaySessionId(listener: (id: string | undefined) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
