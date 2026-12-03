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
 * per recipient, an expiry), all enforced by the contract. Configured ONLY here, never from chat.
 */
export function AutopayPanel() {
  const auth = useAuthSession();
  const session = auth.session;
  const api = useMemo(() => (session ? createAutopayApi(session.token) : undefined), [session]);
  const [chainId, setChainId] = useState<number | undefined>(session?.chainId);
  const [snapshot, setSnapshot] = useState<AutopaySnapshot>();
  const [abi, setAbi] = useState<Abi>();
  const [error, setError] = useState("");
  /** The setup wizard owns the screen from "Set up" until it finishes or the user leaves it. */
  const [settingUp, setSettingUp] = useState(false);

  useEffect(() => { setChainId(session?.chainId); }, [session?.chainId]);

  const accept = useCallback((next: AutopaySnapshot) => {
    setSnapshot(next);
    setError("");
    setAutopayReady(next.status.chainId, autopayReadyFrom(next.status));
  }, []);

  const refresh = useCallback(async (next?: AutopayStatus) => {
    if (!api || chainId === undefined) return;
    try {
      const status = next ?? await api.status(chainId);
      const results: AutopayReport[] = status.available && status.state === "active" ? await api.results(chainId) : [];
      accept({ status, results });
    } catch (e) {
      setError(describe(e));
    }
  }, [api, chainId, accept]);

  // One read when the page or network changes; afterwards every action refreshes explicitly.
  useEffect(() => {
    setSnapshot(undefined);
    void refresh();
  }, [refresh]);

  // Background polling only while a vault is active (to show new payments and gas), never during setup.
  const active = snapshot?.status.state === "active";
  useEffect(() => {
    if (!api || chainId === undefined || !active || settingUp) return;
    return pollAutopay(api, chainId, accept, (e) => setError(describe(e)), 15_000);
  }, [api, chainId, active, settingUp, accept]);

  useEffect(() => {
    if (!api) return;
    api.abi().then((a) => setAbi(a as Abi)).catch(() => undefined);
  }, [api]);

  if (!session || !api || chainId === undefined) return <p className="notice">Sign in with your wallet to use Autopay.</p>;
  // Defaults for fields an older core server does not send yet (restart core after updating).
  const status = snapshot?.status && {
    ...snapshot.status,
    previousVaults: snapshot.status.previousVaults ?? [],
    ready: snapshot.status.ready ?? false,
    notReady: snapshot.status.notReady ?? null,
  };
  if (status?.available === false) return <p className="notice">Autopay is disabled on this server.</p>;

  return (
    <div className="autopay-page">
      <header className="autopay-intro">
        <div>
          <h2>Autopay</h2>
          <p>Pay people you trust without a wallet prompt each time. The money sits in a vault contract <strong>your wallet owns</strong>; the contract enforces your limits.</p>
        </div>
        {appConfig.chains.length > 1 && !settingUp && (
          <select aria-label="Network" value={chainId} onChange={(e) => setChainId(Number(e.target.value))}>
            {appConfig.chains.map((c) => <option key={c.id} value={c.id}>{c.name}{c.id === session.chainId ? " (connected)" : ""}</option>)}
          </select>
        )}
      </header>

      {!status && !error && <div className="autopay-card"><p className="muted">Loading…</p></div>}

      {settingUp && (
        <AutopaySetup api={api} abi={abi} defaultChainId={chainId} previousVaults={status?.previousVaults ?? []}
          onCancel={() => { setSettingUp(false); void refresh(); }}
          onDone={(done) => { setSettingUp(false); if (done !== chainId) setChainId(done); else void refresh(); }} />
      )}

      {!settingUp && status?.state === "none" && (
        <div className="autopay-card autopay-empty">
          <div>
            <h3>Autopay is off on {chainName(chainId)}</h3>
            <p>Set it up once: choose who may be paid and how much, then sign one transaction to create your vault.</p>
          </div>
          <button type="button" className="primary" onClick={() => setSettingUp(true)} disabled={!status.hasRpc}>
            {status.previousVaults.length ? "Set up or restart" : "Set up Autopay"}
          </button>
          {!status.hasRpc && <p className="notice warn">This server has no RPC for this network.</p>}
        </div>
      )}

      {!settingUp && status?.state === "pending" && <FinishSetup api={api} chainId={chainId} onDone={refresh} />}

      {!settingUp && status?.state === "active" && (
        <AutopayManage api={api} abi={abi} status={status} results={snapshot?.results ?? []} onChanged={(next) => void refresh(next)} />
      )}

      {!settingUp && chainId !== session.chainId && status?.state === "active" && (
        <p className="notice">Chat uses Autopay only on the network your wallet is connected to ({chainName(session.chainId)}).</p>
      )}
      {error && <p className="notice warn" role="alert">{error}</p>}
    </div>
  );
}

/** Only after leaving the page mid-setup: the executor exists but the vault was never confirmed here. */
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
    <div className="autopay-card">
      <h3>Finish setting up</h3>
      <p>A setup was started earlier but never confirmed here. If your wallet did deploy the vault, paste the transaction hash or the vault address to verify it. Otherwise, start over (nothing was created on chain).</p>
      <div className="autopay-inline">
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="0x… transaction hash or vault address" aria-label="Deploy transaction or vault" />
        <button type="button" disabled={busy || !/^0x[0-9a-fA-F]{40}([0-9a-fA-F]{24})?$/.test(input)}
          onClick={() => void act(() => api.confirm(input.length === 66 ? { chainId, txHash: input } : { chainId, vaultAddress: input }))}>Verify</button>
        <button type="button" className="text-button" disabled={busy} onClick={() => void act(() => api.forget(chainId))}>Start over</button>
      </div>
      {error && <p className="notice warn" role="alert">{error}</p>}
    </div>
  );
}
