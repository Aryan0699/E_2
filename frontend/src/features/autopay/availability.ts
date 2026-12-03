import { useEffect, useState } from "react";

import { useAuthSession } from "../auth/useAuthSession";
import { createAutopayApi, type AutopayStatus } from "./api";

// Whether the per-message Autopay option can be used on a chain: the user has an ACTIVE, un-paused vault there.
// No secret lives in the browser any more (v2): the vault is on chain, and the server checks it for every message.

const ready = new Map<number, boolean>();
const listeners = new Set<() => void>();

export function setAutopayReady(chainId: number, value: boolean): void {
  if (ready.get(chainId) === value) return;
  ready.set(chainId, value);
  for (const listener of listeners) listener();
}

export function autopayReadyFrom(status: AutopayStatus | undefined): boolean {
  return !!status && status.available && status.state === "active" && !!status.vault && !status.vault.paused;
}

/** True when the signed-in user can send a message with the Autopay option on the connected chain. */
export function useAutopayReady(): boolean {
  const { session } = useAuthSession();
  const chainId = session?.chainId;
  const [value, setValue] = useState(() => (chainId === undefined ? false : ready.get(chainId) ?? false));
  useEffect(() => {
    const update = () => setValue(chainId === undefined ? false : ready.get(chainId) ?? false);
    listeners.add(update);
    update();
    return () => { listeners.delete(update); };
  }, [chainId]);
  useEffect(() => {
    if (!session || chainId === undefined) return;
    let active = true;
    createAutopayApi(session.token).status(chainId)
      .then((status) => { if (active) setAutopayReady(chainId, autopayReadyFrom(status)); })
      .catch(() => { if (active) setAutopayReady(chainId, false); });
    return () => { active = false; };
  }, [session, chainId]);
  return value;
}
