import { useCallback, useEffect, useMemo, useState } from "react";
import type { Abi } from "viem";

import { appConfig } from "../../config/env";
import { useAuthSession } from "../auth/useAuthSession";
import { createAutopayApi, type AutopayReport, type AutopayStatus } from "./api";
import { AutopayManage } from "./AutopayManage";
import { AutopaySetup } from "./AutopaySetup";
import { autopayReadyFrom, setAutopayReady } from "./availability";
import { chainName, describe } from "./format";
import { pollAutopay, type AutopaySnapshot } from "./polling";

/**
 * Autopay v2. Funds sit in a vault contract the user's own wallet deploys and owns; a gas-only executor key on this
 * device may only make bounded transfers from it (allowlisted recipients, caps per payment and per period, a cooldown
 * per recipient, an expiry), all enforced by the contract. Configured ONLY here, never from chat. In chat, Autopay is
 * still an explicit option per message.
 */
export function AutopayPanel() {
  const auth = useAuthSession();
  const session = auth.session;
  const api = useMemo(() => (session ? createAutopayApi(session.token) : undefined), [session]);
  const [chainId, setChainId] = useState<number | undefined>(session?.chainId);
  const [snapshot, setSnapshot] = useState<AutopaySnapshot>();
  const [abi, setAbi] = useState<Abi>();
  const [error, setError] = useState("");
  const [setup, setSetup] = useState(false);

  useEffect(() => { setChainId(session?.chainId); }, [session?.chainId]);

  const accept = useCallback((next: AutopaySnapshot) => {
    setSnapshot(next);
    setError("");
    setAutopayReady(next.status.chainId, autopayReadyFrom(next.status));
  }, []);

  useEffect(() => {
    setSnapshot(undefined);
    if (!api || chainId === undefined) return;
    return pollAutopay(api, chainId, accept, (e) => setError(describe(e)), 8_000);
  }, [api, chainId, accept]);

  useEffect(() => {
    if (!api) return;
    api.abi().then((a) => setAbi(a as Abi)).catch(() => undefined);
  }, [api]);

  const refresh = useCallback(async (next?: AutopayStatus) => {
    if (!api || chainId === undefined) return;
    try {
      const status = next ?? await api.status(chainId);
      const results: AutopayReport[] = status.available ? await api.results(chainId) : [];
      accept({ status, results });
    } catch (e) {
      setError(describe(e));
    }
  }, [api, chainId, accept]);

  if (!session || !api || chainId === undefined) return <p className="notice">Sign in with your wallet to use Autopay.</p>;
  const status = snapshot?.status;
  if (status?.available === false) return <p className="notice">Autopay is disabled on this server.</p>;

  return (
    <div className="autopay-panel">
      {appConfig.chains.length > 1 && (
        <label className="autopay-field">
          Network
          <select value={chainId} onChange={(e) => { setSetup(false); setChainId(Number(e.target.value)); }}>
            {appConfig.chains.map((c) => <option key={c.id} value={c.id}>{c.name}{c.id === session.chainId ? " (connected)" : ""}</option>)}
          </select>
        </label>
      )}
      {!status && !error && <p>Loading…</p>}

      {status?.state === "none" && !setup && (
        <div className="emergency-row">
          <span className="badge amber">Autopay off · {chainName(chainId)}</span>
          <button type="button" className="primary" onClick={() => setSetup(true)} disabled={!status.hasRpc}>Set up Autopay</button>
          {!status.hasRpc && <p className="notice warn">This server has no RPC for this network.</p>}
        </div>
      )}
      {status?.state === "none" && setup && (
        <AutopaySetup api={api} abi={abi} defaultChainId={chainId}
          onDone={(done) => { setSetup(false); if (done !== chainId) setChainId(done); else void refresh(); }} />
      )}
      {status?.state === "pending" && <FinishSetup api={api} chainId={chainId} onDone={refresh} />}
      {status?.state === "active" && (
        <AutopayManage api={api} abi={abi} status={status} results={snapshot?.results ?? []} onChanged={(next) => void refresh(next)} />
      )}
      {chainId !== session.chainId && status?.state === "active" && (
        <p className="notice">Chat uses Autopay only on the network your wallet is connected to ({chainName(session.chainId)}).</p>
      )}
      {error && <p className="notice warn" role="alert">{error}</p>}
    </div>
  );
}

/** Setup was started (executor created) but the deploy was not confirmed here, e.g. the page was closed. */
function FinishSetup({ api, chainId, onDone }: { api: ReturnType<typeof createAutopayApi>; chainId: number; onDone: (s?: AutopayStatus) => Promise<void> }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act = async (fn: () => Promise<AutopayStatus>) => {
    setBusy(true);
    setError("");
    try { await onDone(await fn()); } catch (e) { setError(describe(e)); } finally { setBusy(false); }
  };
  const input = value.trim();
  return (
    <div className="autopay-setup">
      <p>Setup was started but not finished. If your wallet already deployed the vault, paste the deploy transaction hash (or the vault address) to verify it. Otherwise start over.</p>
      <div className="emergency-row">
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="0x… transaction hash or vault address" aria-label="Deploy transaction or vault" />
        <button type="button" disabled={busy || !/^0x[0-9a-fA-F]{40}([0-9a-fA-F]{24})?$/.test(input)}
          onClick={() => void act(() => api.confirm(input.length === 66 ? { chainId, txHash: input } : { chainId, vaultAddress: input }))}>Verify</button>
        <button type="button" disabled={busy} onClick={() => void act(() => api.forget(chainId))}>Start over</button>
      </div>
      {error && <p className="notice warn" role="alert">{error}</p>}
    </div>
  );
}
