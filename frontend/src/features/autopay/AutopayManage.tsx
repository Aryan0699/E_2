import { useEffect, useMemo, useState } from "react";
import type { Abi, Address } from "viem";

import type { AuditRow, AutopayApi, AutopayReport, AutopayStatus, HardPolicy, SoftPolicy, VaultEvent } from "./api";
import {
  COOLDOWNS, NATIVE, PERIODS, VALIDITY, amount, chainName, describe, duration, fromBase, nativeMeta, parseAddresses, short,
  toBase, when, type TokenMeta,
} from "./format";
import { useVaultWallet } from "./useVaultWallet";

type Tab = "local" | "onchain" | "activity";

/**
 * An active vault. Two ways to change the rules, and nothing else:
 *   Local update (0 gas)        tighten / pause / uncheck: stored here, must stay inside the on-chain ceiling.
 *   On-chain update (wallet)    raise caps, extend expiry, add recipients or tokens, deposit/withdraw, revoke.
 */
export function AutopayManage({ api, abi, status, results, onChanged }: {
  api: AutopayApi;
  abi: Abi | undefined;
  status: AutopayStatus;
  results: AutopayReport[];
  onChanged: (next?: AutopayStatus) => void;
}) {
  const chainId = status.chainId;
  const wallet = useVaultWallet(chainId);
  const vault = status.vault!;
  const hard = status.hard;
  const soft = status.soft;
  const [metas, setMetas] = useState<Record<string, TokenMeta>>({ [NATIVE]: nativeMeta(chainId) });
  const [tab, setTab] = useState<Tab>("local");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const tokenKey = hard?.tokens.map((t) => t.token).join(",") ?? "";
  useEffect(() => {
    let active = true;
    for (const token of tokenKey.split(",").filter(Boolean)) {
      if (metas[token]) continue;
      wallet.tokenMeta(token).then((meta) => { if (active) setMetas((m) => ({ ...m, [token]: meta })); }).catch(() => undefined);
    }
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenKey]);

  async function run(label: string, action: () => Promise<AutopayStatus | void>) {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const next = await action();
      setNote(label);
      onChanged(next ?? undefined);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  /** An owner transaction on the vault, then re-read the hard policy (the soft one is clamped into it). */
  const onchain = (label: string, functionName: string, args: readonly unknown[], value?: bigint) =>
    run(label, async () => {
      if (!abi) throw new Error("The vault ABI is not loaded yet.");
      await wallet.call(vault.vaultAddress as Address, abi, functionName, args, value);
      return api.sync(chainId);
    });

  const nowSec = Math.floor(Date.now() / 1000);
  const revoked = !!hard && (!hard.active || /^0x0{40}$/.test(hard.executor));
  const expired = !!hard && hard.expiry <= nowSec;
  const lowGas = vault.executorBalanceWei !== null && BigInt(vault.executorBalanceWei) < 10n ** 15n;
  const badge = revoked ? ["red", "Revoked on chain"] : expired ? ["amber", "Expired"] : vault.paused ? ["amber", "Paused"] : ["green", "On"];

  return (
    <div className="autopay-manage">
      <div className="emergency-row">
        <span className={`badge ${badge[0]}`}>Autopay: {badge[1]} · {chainName(chainId)}</span>
        {!revoked && (
          <label className="autopay-toggle">
            <input type="checkbox" checked={!vault.paused} disabled={busy}
              onChange={(e) => void run(e.target.checked ? "Autopay resumed." : "Autopay paused (no gas).", () => api.pause(chainId, !e.target.checked))} />
            {vault.paused ? "Paused" : "On"} <small>(instant, no gas)</small>
          </label>
        )}
      </div>

      <dl className="autopay-facts">
        <dt>Your vault</dt><dd><code title={vault.vaultAddress ?? ""}>{short(vault.vaultAddress)}</code> owned by your wallet <code>{short(vault.ownerAddress)}</code></dd>
        <dt>Executor (this device)</dt>
        <dd>
          <code title={vault.executorAddress}>{short(vault.executorAddress)}</code> · gas {amount(vault.executorBalanceWei, nativeMeta(chainId))}
          {lowGas && <span className="notice warn"> Low on gas: top it up below.</span>}
        </dd>
        {hard && <><dt>Valid until</dt><dd>{when(hard.expiry)}{soft && soft.expiry < hard.expiry ? ` (your local rules: ${when(soft.expiry)})` : ""}</dd></>}
        {hard && <><dt>Same recipient again after</dt><dd>{duration(hard.minInterval)}{soft && soft.minInterval > hard.minInterval ? ` (local: ${duration(soft.minInterval)})` : ""}</dd></>}
      </dl>
      {status.chainError && <p className="notice warn">The network could not be reached; showing what is stored locally.</p>}

      {hard && <LimitsTable hard={hard} soft={soft} metas={metas} />}

      <div className="autopay-tabs" role="tablist">
        {([["local", "Local update (no gas)"], ["onchain", "On-chain update (wallet)"], ["activity", "Activity"]] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>

      {tab === "local" && hard && soft && (
        <LocalUpdate hard={hard} soft={soft} metas={metas} busy={busy}
          onSave={(next) => void run("Local rules saved.", () => api.updateSoft(chainId, next))}
          onUseOnchain={() => setTab("onchain")} />
      )}
      {tab === "onchain" && hard && (
        <OnchainUpdate hard={hard} metas={metas} busy={busy || wallet.busy} chainId={chainId} wallet={wallet} abi={abi}
          vaultAddress={vault.vaultAddress as Address} executor={vault.executorAddress}
          onchain={onchain} run={run} api={api} />
      )}
      {tab === "activity" && <Activity api={api} chainId={chainId} results={results} metas={metas} />}

      {revoked && (
        <div className="emergency-row">
          <p>This vault no longer lets this device pay. Withdraw what is left in the On-chain tab, then remove it here to set up again.</p>
          <button type="button" disabled={busy} onClick={() => void run("Removed from this device.", () => api.forget(chainId))}>Remove from this device</button>
        </div>
      )}
      {note && <p className="notice" role="status">{note}</p>}
      {error && <p className="notice warn" role="alert">{error}</p>}
    </div>
  );
}

function LimitsTable({ hard, soft, metas }: { hard: HardPolicy; soft: SoftPolicy | null; metas: Record<string, TokenMeta> }) {
  return (
    <>
      <table className="autopay-table">
        <thead>
          <tr><th>Token</th><th>In vault</th><th>Max per payment<br /><small>on chain / local</small></th><th>Per period<br /><small>on chain / local</small></th><th>Left this period</th></tr>
        </thead>
        <tbody>
          {hard.tokens.map((t) => {
            const meta = metas[t.token];
            const local = soft?.tokens.find((s) => s.token === t.token);
            return (
              <tr key={t.token}>
                <td>{meta?.symbol ?? short(t.token)}</td>
                <td>{amount(t.balance, meta)}</td>
                <td>{amount(t.maxPerTx, meta)} / {local ? amount(local.maxPerTx, meta) : "off"}</td>
                <td>{amount(t.periodLimit, meta)} / {local ? amount(local.periodLimit, meta) : "off"} <small>per {duration(t.periodDuration)}</small></td>
                <td>{amount(t.remainingInPeriod, meta)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p>Recipients: {hard.recipients.map((r) => (
        <code key={r} className={soft?.recipients.includes(r) ? "" : "muted"} title={soft?.recipients.includes(r) ? "enabled" : "disabled locally"}>{short(r)}</code>
      ))}</p>
    </>
  );
}

function LocalUpdate({ hard, soft, metas, busy, onSave, onUseOnchain }: {
  hard: HardPolicy; soft: SoftPolicy; metas: Record<string, TokenMeta>; busy: boolean;
  onSave: (next: SoftPolicy) => void; onUseOnchain: () => void;
}) {
  const [draft, setDraft] = useState(() => ({
    paused: soft.paused,
    recipients: new Set(soft.recipients),
    minInterval: soft.minInterval,
    expiryDays: String(Math.max(0, Math.round((soft.expiry - Date.now() / 1000) / 86_400 * 10) / 10)),
    tokens: Object.fromEntries(hard.tokens.map((t) => {
      const local = soft.tokens.find((s) => s.token === t.token);
      const d = metas[t.token]?.decimals ?? 18;
      return [t.token, { on: !!local, maxPerTx: fromBase(local?.maxPerTx ?? t.maxPerTx, d), periodLimit: fromBase(local?.periodLimit ?? t.periodLimit, d) }];
    })) as Record<string, { on: boolean; maxPerTx: string; periodLimit: string }>,
  }));
  const [problem, setProblem] = useState("");

  function save() {
    setProblem("");
    try {
      const expiry = Math.floor(Date.now() / 1000 + Number(draft.expiryDays) * 86_400);
      if (!Number.isFinite(expiry)) throw new Error("Enter the number of days.");
      const next: SoftPolicy = {
        paused: draft.paused,
        expiry: Math.min(expiry, hard.expiry),
        minInterval: draft.minInterval,
        recipients: hard.recipients.filter((r) => draft.recipients.has(r)),
        tokens: hard.tokens.flatMap((t) => {
          const row = draft.tokens[t.token];
          if (!row?.on) return [];
          const meta = metas[t.token] ?? nativeMeta(1);
          const maxPerTx = toBase(row.maxPerTx, meta.decimals, `${meta.symbol} max per payment`);
          const periodLimit = toBase(row.periodLimit, meta.decimals, `${meta.symbol} per period`);
          if (maxPerTx > BigInt(t.maxPerTx) || periodLimit > BigInt(t.periodLimit)) {
            throw new RaiseError(`${meta.symbol}: that is above the on-chain limit (${amount(t.maxPerTx, meta)} per payment, ${amount(t.periodLimit, meta)} per period).`);
          }
          if (maxPerTx > periodLimit) throw new Error(`${meta.symbol}: the per-payment cap cannot be above the period limit.`);
          return [{ token: t.token, maxPerTx: maxPerTx.toString(), periodLimit: periodLimit.toString() }];
        }),
      };
      if (draft.minInterval < hard.minInterval) throw new RaiseError("A shorter wait than the on-chain one needs an on-chain update.");
      if (expiry > hard.expiry + 60) throw new RaiseError("A later expiry than the on-chain one needs an on-chain update.");
      onSave(next);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      if (e instanceof RaiseError) setProblem(`${e.message} Use "On-chain update" to raise it (signed in your wallet).`);
    }
  }

  return (
    <div className="autopay-update">
      <p>Tighten, pause or switch things off instantly, without gas. These rules can only be <strong>stricter or equal</strong> to the on-chain ones.</p>
      <label className="autopay-toggle"><input type="checkbox" checked={draft.paused} onChange={(e) => setDraft({ ...draft, paused: e.target.checked })} /> Paused</label>
      <table className="autopay-table">
        <thead><tr><th>On</th><th>Token</th><th>Max per payment</th><th>Max per period</th></tr></thead>
        <tbody>
          {hard.tokens.map((t) => {
            const row = draft.tokens[t.token]!;
            const set = (change: Partial<typeof row>) => setDraft({ ...draft, tokens: { ...draft.tokens, [t.token]: { ...row, ...change } } });
            return (
              <tr key={t.token}>
                <td><input type="checkbox" checked={row.on} onChange={(e) => set({ on: e.target.checked })} aria-label="enabled" /></td>
                <td>{metas[t.token]?.symbol ?? short(t.token)}</td>
                <td><input inputMode="decimal" value={row.maxPerTx} onChange={(e) => set({ maxPerTx: e.target.value })} disabled={!row.on} /></td>
                <td><input inputMode="decimal" value={row.periodLimit} onChange={(e) => set({ periodLimit: e.target.value })} disabled={!row.on} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <fieldset className="autopay-recipients">
        <legend>Recipients (only ones the vault allows)</legend>
        {hard.recipients.map((r) => (
          <label key={r}>
            <input type="checkbox" checked={draft.recipients.has(r)} onChange={(e) => {
              const next = new Set(draft.recipients);
              if (e.target.checked) next.add(r); else next.delete(r);
              setDraft({ ...draft, recipients: next });
            }} /> <code>{r}</code>
          </label>
        ))}
      </fieldset>
      <div className="autopay-limits">
        <label>Same recipient again after
          <select value={draft.minInterval} onChange={(e) => setDraft({ ...draft, minInterval: Number(e.target.value) })}>
            {[...new Set([hard.minInterval, ...COOLDOWNS.map((c) => c.seconds)])].filter((s) => s >= hard.minInterval).sort((a, b) => a - b)
              .map((s) => <option key={s} value={s}>{duration(s)}</option>)}
          </select>
        </label>
        <label>Expire my local rules in (days)<input inputMode="decimal" value={draft.expiryDays} onChange={(e) => setDraft({ ...draft, expiryDays: e.target.value })} /></label>
      </div>
      <div className="emergency-row">
        <button type="button" className="primary" disabled={busy} onClick={save}>Save local rules</button>
        <button type="button" className="text-button" onClick={onUseOnchain}>Need more? On-chain update</button>
      </div>
      {problem && <p className="notice warn" role="alert">{problem}</p>}
    </div>
  );
}

class RaiseError extends Error {}

function OnchainUpdate({ hard, metas, busy, chainId, wallet, abi, vaultAddress, executor, onchain, run, api }: {
  hard: HardPolicy; metas: Record<string, TokenMeta>; busy: boolean; chainId: number;
  wallet: ReturnType<typeof useVaultWallet>; abi: Abi | undefined; vaultAddress: Address; executor: string;
  onchain: (label: string, fn: string, args: readonly unknown[], value?: bigint) => Promise<void>;
  run: (label: string, action: () => Promise<AutopayStatus | void>) => Promise<void>;
  api: AutopayApi;
}) {
  const [token, setToken] = useState(hard.tokens[0]?.token ?? NATIVE);
  const [newToken, setNewToken] = useState("");
  const [limits, setLimits] = useState({ maxPerTx: "", periodLimit: "", period: hard.tokens[0]?.periodDuration ?? 86_400 });
  const [recipients, setRecipients] = useState("");
  const [removeR, setRemoveR] = useState(hard.recipients[0] ?? "");
  const [validity, setValidity] = useState<number>(30 * 86_400);
  const [cooldown, setCooldown] = useState<number>(hard.minInterval);
  const [moneyToken, setMoneyToken] = useState(hard.tokens[0]?.token ?? NATIVE);
  const [money, setMoney] = useState("");
  const [gas, setGas] = useState("0.005");
  const [problem, setProblem] = useState("");
  const meta = (t: string) => metas[t] ?? nativeMeta(chainId);
  const guard = (fn: () => Promise<void>) => async () => {
    setProblem("");
    try { await fn(); } catch (e) { setProblem(describe(e)); }
  };

  const setTokenLimits = guard(async () => {
    let address = token;
    let m = meta(token);
    if (token === "new") {
      [address] = parseAddresses(newToken) as [string];
      if (!address) throw new Error("Enter the token address.");
      m = await wallet.tokenMeta(address);
    }
    const maxPerTx = toBase(limits.maxPerTx, m.decimals, "Max per payment");
    const periodLimit = toBase(limits.periodLimit, m.decimals, "Max per period");
    if (maxPerTx > periodLimit) throw new Error("The per-payment cap cannot be above the period limit.");
    await onchain(`${m.symbol} limits updated on chain.`, "setTokenLimits", [[{ token: address, maxPerTx, periodLimit, periodDuration: BigInt(limits.period) }]]);
  });

  return (
    <div className="autopay-update">
      <p>Each action below is a transaction <strong>you sign in your wallet</strong> (gas applies). Nothing here can be done by this server or the assistant.</p>

      <h4>Token limits (raise, lower, or add a token)</h4>
      <div className="emergency-row">
        <select value={token} onChange={(e) => setToken(e.target.value)} aria-label="Token">
          {hard.tokens.map((t) => <option key={t.token} value={t.token}>{meta(t.token).symbol}</option>)}
          <option value="new">Add a token…</option>
        </select>
        {token === "new" && <input placeholder="ERC-20 address" value={newToken} onChange={(e) => setNewToken(e.target.value)} />}
        <input inputMode="decimal" placeholder="Max per payment" value={limits.maxPerTx} onChange={(e) => setLimits({ ...limits, maxPerTx: e.target.value })} />
        <input inputMode="decimal" placeholder="Max per period" value={limits.periodLimit} onChange={(e) => setLimits({ ...limits, periodLimit: e.target.value })} />
        <select value={limits.period} onChange={(e) => setLimits({ ...limits, period: Number(e.target.value) })} aria-label="Period">
          {PERIODS.map((p) => <option key={p.seconds} value={p.seconds}>per {p.label}</option>)}
        </select>
        <button type="button" disabled={busy} onClick={() => void setTokenLimits()}>Update limits</button>
        {token !== "new" && hard.tokens.length > 1 && (
          <button type="button" disabled={busy} onClick={() => void onchain(`${meta(token).symbol} disabled on chain.`, "disableToken", [token])}>Disable token</button>
        )}
      </div>

      <h4>Recipients</h4>
      <div className="emergency-row">
        <input placeholder="Addresses to allow (space or comma separated)" value={recipients} onChange={(e) => setRecipients(e.target.value)} />
        <button type="button" disabled={busy} onClick={() => void guard(async () => {
          const list = parseAddresses(recipients);
          if (list.includes(executor.toLowerCase())) throw new Error("The executor can never be a recipient.");
          await onchain("Recipients added on chain.", "addRecipients", [list]);
          setRecipients("");
        })()}>Allow</button>
      </div>
      {hard.recipients.length > 0 && (
        <div className="emergency-row">
          <select value={removeR} onChange={(e) => setRemoveR(e.target.value)} aria-label="Recipient to remove">
            {hard.recipients.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          <button type="button" disabled={busy || !removeR} onClick={() => void onchain("Recipient removed on chain.", "removeRecipients", [[removeR]])}>Remove</button>
        </div>
      )}

      <h4>Validity and cooldown</h4>
      <div className="emergency-row">
        <select value={validity} onChange={(e) => setValidity(Number(e.target.value))} aria-label="New validity">
          {VALIDITY.map((v) => <option key={v.seconds} value={v.seconds}>{v.label} from now</option>)}
        </select>
        <button type="button" disabled={busy} onClick={() => void onchain("Expiry updated on chain.", "setExpiry", [BigInt(Math.floor(Date.now() / 1000) + validity)])}>Set expiry</button>
        <select value={cooldown} onChange={(e) => setCooldown(Number(e.target.value))} aria-label="Cooldown">
          {[...new Set([hard.minInterval, ...COOLDOWNS.map((c) => c.seconds)])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{duration(s)}</option>)}
        </select>
        <button type="button" disabled={busy} onClick={() => void onchain("Cooldown updated on chain.", "setMinInterval", [BigInt(cooldown)])}>Set cooldown</button>
      </div>

      <h4>Funds</h4>
      <div className="emergency-row">
        <select value={moneyToken} onChange={(e) => setMoneyToken(e.target.value)} aria-label="Token">
          {hard.tokens.map((t) => <option key={t.token} value={t.token}>{meta(t.token).symbol}</option>)}
        </select>
        <input inputMode="decimal" placeholder="Amount" value={money} onChange={(e) => setMoney(e.target.value)} />
        <button type="button" disabled={busy} onClick={() => void guard(async () => {
          if (!abi) throw new Error("The vault ABI is not loaded yet.");
          const base = toBase(money, meta(moneyToken).decimals, "Amount");
          await run(`Deposited ${amount(base, meta(moneyToken))}.`, async () => { await wallet.deposit(vaultAddress, abi, moneyToken, base); return api.sync(chainId); });
        })()}>Deposit</button>
        <button type="button" disabled={busy} onClick={() => void guard(async () => {
          const base = toBase(money, meta(moneyToken).decimals, "Amount");
          await onchain(`Withdrew ${amount(base, meta(moneyToken))} to your wallet.`, "withdraw", [moneyToken, base]);
        })()}>Withdraw to my wallet</button>
      </div>
      <div className="emergency-row">
        <input inputMode="decimal" value={gas} onChange={(e) => setGas(e.target.value)} aria-label="Executor gas top-up" />
        <button type="button" disabled={busy} onClick={() => void guard(async () => {
          const base = toBase(gas, 18, "Gas top-up");
          await run("Executor topped up.", async () => { await wallet.sendTx({ to: executor as Address, value: base }); return api.status(chainId); });
        })()}>Top up executor gas</button>
      </div>

      <h4>Stop for good</h4>
      <div className="emergency-row">
        <button type="button" className="danger-button" disabled={busy}
          onClick={() => void onchain("Revoked: this device can no longer pay, and everything was returned to your wallet.", "revokeAndWithdraw", [hard.tokens.map((t) => t.token)])}>
          Revoke and withdraw everything
        </button>
      </div>
      {problem && <p className="notice warn" role="alert">{problem}</p>}
    </div>
  );
}

function Activity({ api, chainId, results, metas }: { api: AutopayApi; chainId: number; results: AutopayReport[]; metas: Record<string, TokenMeta> }) {
  const [events, setEvents] = useState<VaultEvent[]>();
  const [audit, setAudit] = useState<AuditRow[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    Promise.all([api.events(chainId), api.audit(chainId, 50)])
      .then(([e, a]) => { if (active) { setEvents(e); setAudit(a); } })
      .catch((e: unknown) => { if (active) setError(describe(e)); });
    return () => { active = false; };
  }, [api, chainId]);
  const describeEvent = useMemo(() => (e: VaultEvent) => {
    const a = e.args as Record<string, string>;
    const m = metas[(a.token ?? "").toLowerCase()];
    switch (e.event) {
      case "Executed": return `Paid ${amount(a.amount, m)} to ${short(a.to)}`;
      case "Deposited": return `Deposit ${amount(a.amount, m)}`;
      case "Withdrawn": return `Withdrew ${amount(a.amount, m)}`;
      case "TokenLimitsSet": return `Limits for ${m?.symbol ?? short(a.token)}: ${amount(a.maxPerTx, m)} per payment, ${amount(a.periodLimit, m)} per period`;
      case "RecipientAdded": return `Allowed ${short(a.recipient)}`;
      case "RecipientRemoved": return `Removed ${short(a.recipient)}`;
      case "ExpirySet": return `Expiry ${when(Number(a.expiry))}`;
      case "MinIntervalSet": return `Cooldown ${duration(Number(a.minInterval))}`;
      case "ExecutorSet": return /^0x0{40}$/.test(a.executor ?? "") ? "Executor removed" : `Executor ${short(a.executor)}`;
      case "ActiveSet": return a.active ? "Activated" : "Deactivated";
      case "Configured": return "Vault created";
      case "Revoked": return "Revoked";
      default: return e.event;
    }
  }, [metas]);
  return (
    <div className="autopay-activity">
      <h4>Payments</h4>
      {results.length === 0 ? <p>No Autopay payments yet.</p> : (
        <ul>{results.map((r) => <li key={r.ticketId}><span className={`badge ${r.status === "succeeded" ? "green" : r.status === "running" ? "amber" : "red"}`}>{r.status}</span> {r.headline}</li>)}</ul>
      )}
      <h4>On chain (from your vault's own events)</h4>
      {events === undefined ? <p>Loading…</p> : events.length === 0 ? <p>No events.</p> : (
        <ul>{events.map((e, i) => <li key={`${e.txHash}-${i}`}>{describeEvent(e)} <small>block {e.blockNumber}</small></li>)}</ul>
      )}
      <h4>On this device (routing decisions, local rule changes)</h4>
      {audit === undefined ? <p>Loading…</p> : (
        <ul>{audit.map((a, i) => <li key={i}><small>{new Date(a.createdAt).toLocaleString()}</small> {a.action}: {a.outcome}{a.detail ? ` (${a.detail.length > 80 ? `${a.detail.slice(0, 80)}…` : a.detail})` : ""}</li>)}</ul>
      )}
      {error && <p className="notice warn">{error}</p>}
    </div>
  );
}
