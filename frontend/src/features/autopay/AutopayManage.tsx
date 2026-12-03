import { useEffect, useMemo, useState } from "react";
import type { Abi, Address } from "viem";

import type { AuditRow, AutopayApi, AutopayReport, AutopayStatus, HardPolicy, SoftPolicy, VaultEvent } from "./api";
import {
  COOLDOWNS, NATIVE, PERIODS, VALIDITY, amount, chainName, describe, duration, fromBase, nativeMeta, parseAddresses,
  policyUpdate, short, toBase, when, type PolicyUpdate, type TokenMeta,
} from "./format";
import { useVaultWallet } from "./useVaultWallet";

type Tab = "rules" | "onchain" | "funds" | "activity";

const NOT_READY: Record<string, { tone: "amber" | "red"; label: string; text: string }> = {
  autopay_paused: { tone: "amber", label: "Paused", text: "Paused on this device. Turn it back on with the switch; no gas needed." },
  autopay_executor_no_gas: { tone: "amber", label: "Needs gas", text: "The executor has no ETH for network fees, so it cannot pay yet. Top it up in Funds." },
  vault_expired: { tone: "amber", label: "Expired", text: "The vault's permission expired. Extend it in \"Change on chain\"." },
  vault_revoked: { tone: "red", label: "Revoked", text: "This vault no longer lets this device pay." },
  autopay_chain_unavailable: { tone: "amber", label: "Offline", text: "The network could not be reached; showing what is stored locally." },
};

/**
 * An active vault. Two ways to change the rules:
 *   Rules (no gas)              tighten / pause / uncheck, stored here, always inside the on-chain ceiling;
 *   Change on chain (1 tx)      everything else, edited as ONE draft and signed once in the user's wallet.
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
  const [tab, setTab] = useState<Tab>(status.notReady === "autopay_executor_no_gas" ? "funds" : "rules");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const tokenKey = hard?.tokens.map((t) => t.token).join(",") ?? "";
  useEffect(() => {
    let alive = true;
    for (const token of tokenKey.split(",").filter(Boolean)) {
      if (metas[token]) continue;
      wallet.tokenMeta(token).then((meta) => { if (alive) setMetas((m) => ({ ...m, [token]: meta })); }).catch(() => undefined);
    }
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenKey]);

  // A revoked vault is of no use to this device: drop it here automatically; the setup screen offers to restart it.
  useEffect(() => {
    if (status.notReady === "vault_revoked") void api.forget(chainId).then((next) => onChanged(next)).catch(() => undefined);
  }, [status.notReady, api, chainId, onChanged]);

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

  const info = status.notReady ? NOT_READY[status.notReady] : undefined;
  const meta = (t: string) => metas[t] ?? nativeMeta(chainId);
  const native = hard?.tokens.find((t) => t.token === NATIVE);

  return (
    <div className="autopay-manage">
      <section className={`autopay-card autopay-status ${status.ready ? "ok" : info?.tone ?? "amber"}`}>
        <div className="autopay-status-main">
          <span className={`badge ${status.ready ? "green" : info?.tone ?? "amber"}`}>{status.ready ? "On" : info?.label ?? "Not ready"}</span>
          <div>
            <strong>{status.ready ? `Autopay is paying on ${chainName(chainId)}` : info?.text ?? "Autopay cannot pay right now."}</strong>
            <small>Vault <code title={vault.vaultAddress ?? ""}>{short(vault.vaultAddress)}</code> · owned by your wallet <code>{short(vault.ownerAddress)}</code></small>
          </div>
        </div>
        <label className="autopay-switch" title="Instant, no gas">
          <span>{vault.paused ? "Paused" : "On"}</span>
          <button type="button" role="switch" aria-checked={!vault.paused} aria-label="Autopay on this device" disabled={busy}
            className={`switch ${vault.paused ? "" : "on"}`}
            onClick={() => void run(vault.paused ? "Autopay resumed." : "Autopay paused (no gas).", () => api.pause(chainId, !vault.paused))}>
            <span />
          </button>
        </label>
      </section>

      {hard && (
        <section className="autopay-stats">
          <Stat label="In vault" value={hard.tokens.map((t) => amount(t.balance, meta(t.token))).join(" · ") || "-"} />
          <Stat label="Left this period" value={hard.tokens.map((t) => amount(t.remainingInPeriod, meta(t.token))).join(" · ") || "-"} />
          <Stat label="Valid until" value={new Date(hard.expiry * 1000).toLocaleDateString()} />
          <Stat label="Executor gas" value={amount(vault.executorBalanceWei, nativeMeta(chainId))}
            warn={status.notReady === "autopay_executor_no_gas"} />
        </section>
      )}

      <div className="autopay-tabs" role="tablist">
        {([["rules", "Rules"], ["onchain", "Change on chain"], ["funds", "Funds"], ["activity", "Activity"]] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>

      <section className="autopay-card">
        {tab === "rules" && hard && soft && (
          <LocalRules hard={hard} soft={soft} metas={metas} busy={busy}
            onSave={(next) => void run("Rules saved (no gas).", () => api.updateSoft(chainId, next))}
            onUseOnchain={() => setTab("onchain")} />
        )}
        {tab === "onchain" && hard && (
          <OnchainDraft hard={hard} metas={metas} busy={busy || wallet.busy} executor={vault.executorAddress}
            tokenMeta={wallet.tokenMeta}
            onSign={(update, value, summary) => void run(`Updated on chain: ${summary.length} change${summary.length === 1 ? "" : "s"} in one transaction.`, async () => {
              if (!abi) throw new Error("The vault ABI is not loaded yet.");
              await wallet.call(vault.vaultAddress as Address, abi, "updatePolicy", [update], value);
              return api.sync(chainId);
            })} />
        )}
        {tab === "funds" && hard && (
          <Funds hard={hard} metas={metas} busy={busy || wallet.busy} chainId={chainId}
            executorBalance={vault.executorBalanceWei} executorMin={vault.executorMinGasWei}
            onDeposit={(token, base) => void run(`Deposited ${amount(base, meta(token))}.`, async () => {
              if (!abi) throw new Error("The vault ABI is not loaded yet.");
              await wallet.deposit(vault.vaultAddress as Address, abi, token, base);
              return api.sync(chainId);
            })}
            onWithdraw={(token, base) => void run(`Withdrew ${amount(base, meta(token))} to your wallet.`, async () => {
              if (!abi) throw new Error("The vault ABI is not loaded yet.");
              await wallet.call(vault.vaultAddress as Address, abi, "withdraw", [token, base]);
              return api.sync(chainId);
            })}
            onGas={(base) => void run("Executor topped up.", async () => {
              await wallet.sendTx({ to: vault.executorAddress as Address, value: base });
              return api.status(chainId);
            })}
            onRevoke={() => void run("Revoked, and everything was returned to your wallet. You can restart this vault later.", async () => {
              if (!abi) throw new Error("The vault ABI is not loaded yet.");
              await wallet.call(vault.vaultAddress as Address, abi, "revokeAndWithdraw", [hard.tokens.map((t) => t.token)]);
              return api.forget(chainId);
            })}
            onStop={() => void run("This device stopped using the vault. You can restart it later.", () => api.forget(chainId))} />
        )}
        {tab === "activity" && <Activity api={api} chainId={chainId} results={results} metas={metas} />}
      </section>

      {native === undefined && hard && <p className="muted">ETH is not enabled in this vault.</p>}
      {note && <p className="notice" role="status">{note}</p>}
      {error && <p className="notice warn" role="alert">{error}</p>}
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return <div className={`autopay-stat ${warn ? "warn" : ""}`}><small>{label}</small><strong>{value}</strong></div>;
}

// ── Rules (local, no gas) ────────────────────────────────────────────────────

function LocalRules({ hard, soft, metas, busy, onSave, onUseOnchain }: {
  hard: HardPolicy; soft: SoftPolicy; metas: Record<string, TokenMeta>; busy: boolean;
  onSave: (next: SoftPolicy) => void; onUseOnchain: () => void;
}) {
  const initial = () => ({
    recipients: new Set(soft.recipients),
    minInterval: soft.minInterval,
    expiryDays: String(Math.max(0, Math.round(((soft.expiry - Date.now() / 1000) / 86_400) * 10) / 10)),
    tokens: Object.fromEntries(hard.tokens.map((t) => {
      const local = soft.tokens.find((s) => s.token === t.token);
      const d = metas[t.token]?.decimals ?? 18;
      return [t.token, { on: !!local, maxPerTx: fromBase(local?.maxPerTx ?? t.maxPerTx, d), periodLimit: fromBase(local?.periodLimit ?? t.periodLimit, d) }];
    })) as Record<string, { on: boolean; maxPerTx: string; periodLimit: string }>,
  });
  const [draft, setDraft] = useState(initial);
  const [problem, setProblem] = useState("");
  // Re-read when the on-chain or local policy changes (e.g. after a sync), and once token decimals are known.
  const key = JSON.stringify(soft) + JSON.stringify(hard.tokens.map((t) => [t.token, t.maxPerTx, t.periodLimit])) + Object.keys(metas).join();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setDraft(initial()), [key]);

  function save() {
    setProblem("");
    try {
      const days = Number(draft.expiryDays);
      if (!Number.isFinite(days) || days <= 0) throw new Error("Enter how many days your rules stay valid.");
      const expiry = Math.floor(Date.now() / 1000 + days * 86_400);
      if (expiry > hard.expiry + 60) throw new Raise(`The vault itself expires ${when(hard.expiry)}.`);
      const tokens = hard.tokens.flatMap((t) => {
        const row = draft.tokens[t.token];
        if (!row?.on) return [];
        const m = metas[t.token] ?? nativeMeta(1);
        const maxPerTx = toBase(row.maxPerTx, m.decimals, `${m.symbol} per payment`);
        const periodLimit = toBase(row.periodLimit, m.decimals, `${m.symbol} per period`);
        if (maxPerTx > BigInt(t.maxPerTx) || periodLimit > BigInt(t.periodLimit)) {
          throw new Raise(`${m.symbol} is capped on chain at ${amount(t.maxPerTx, m)} per payment and ${amount(t.periodLimit, m)} per period.`);
        }
        if (maxPerTx > periodLimit) throw new Error(`${m.symbol}: per payment cannot be more than per period.`);
        return [{ token: t.token, maxPerTx: maxPerTx.toString(), periodLimit: periodLimit.toString() }];
      });
      onSave({ paused: soft.paused, expiry, minInterval: draft.minInterval, recipients: hard.recipients.filter((r) => draft.recipients.has(r)), tokens });
    } catch (e) {
      setProblem(e instanceof Raise ? `${e.message} To go higher, use "Change on chain".` : (e as Error).message);
    }
  }

  return (
    <div className="autopay-form">
      <p className="muted">Instant and free. These can only be <strong>stricter or equal</strong> to the on-chain limits.</p>
      <div className="autopay-rows">
        {hard.tokens.map((t) => {
          const row = draft.tokens[t.token]!;
          const m = metas[t.token];
          const set = (change: Partial<typeof row>) => setDraft({ ...draft, tokens: { ...draft.tokens, [t.token]: { ...row, ...change } } });
          return (
            <div className="autopay-row" key={t.token}>
              <label className="autopay-check"><input type="checkbox" checked={row.on} onChange={(e) => set({ on: e.target.checked })} /> {m?.symbol ?? short(t.token)}</label>
              <label>Per payment<input inputMode="decimal" value={row.maxPerTx} disabled={!row.on} onChange={(e) => set({ maxPerTx: e.target.value })} /><small>max {amount(t.maxPerTx, m)}</small></label>
              <label>Per {duration(t.periodDuration)}<input inputMode="decimal" value={row.periodLimit} disabled={!row.on} onChange={(e) => set({ periodLimit: e.target.value })} /><small>max {amount(t.periodLimit, m)}</small></label>
            </div>
          );
        })}
      </div>
      <div className="autopay-chips" role="group" aria-label="Recipients">
        <span className="autopay-label">Who may be paid</span>
        {hard.recipients.map((r) => {
          const on = draft.recipients.has(r);
          return (
            <button type="button" key={r} className={`autopay-chip ${on ? "on" : ""}`} aria-pressed={on} title={r} onClick={() => {
              const next = new Set(draft.recipients);
              if (on) next.delete(r); else next.add(r);
              setDraft({ ...draft, recipients: next });
            }}>{short(r)}</button>
          );
        })}
      </div>
      <div className="autopay-grid2">
        <label className="autopay-field">Same recipient again after
          <select value={draft.minInterval} onChange={(e) => setDraft({ ...draft, minInterval: Number(e.target.value) })}>
            {[...new Set([hard.minInterval, draft.minInterval, ...COOLDOWNS.map((c) => c.seconds)])].filter((s) => s >= hard.minInterval).sort((a, b) => a - b)
              .map((s) => <option key={s} value={s}>{duration(s)}</option>)}
          </select>
        </label>
        <label className="autopay-field">My rules stay valid for (days)
          <input inputMode="decimal" value={draft.expiryDays} onChange={(e) => setDraft({ ...draft, expiryDays: e.target.value })} />
        </label>
      </div>
      <div className="autopay-actions">
        <button type="button" className="primary" disabled={busy} onClick={save}>Save rules</button>
        <button type="button" className="text-button" onClick={onUseOnchain}>Need higher limits?</button>
      </div>
      {problem && <p className="notice warn" role="alert">{problem}</p>}
    </div>
  );
}

class Raise extends Error {}

// ── Change on chain: one draft, one transaction ─────────────────────────────

interface DraftToken { token: string; maxPerTx: string; periodLimit: string; period: number; remove: boolean; added: boolean }

function OnchainDraft({ hard, metas, busy, executor, tokenMeta, onSign }: {
  hard: HardPolicy; metas: Record<string, TokenMeta>; busy: boolean; executor: string;
  tokenMeta: (token: string) => Promise<TokenMeta>;
  onSign: (update: PolicyUpdate, value: bigint | undefined, summary: string[]) => void;
}) {
  const meta = (t: string, extra?: Record<string, TokenMeta>) => extra?.[t] ?? metas[t] ?? nativeMeta(1);
  const fromHard = (): DraftToken[] => hard.tokens.map((t) => ({
    token: t.token, maxPerTx: fromBase(t.maxPerTx, meta(t.token).decimals), periodLimit: fromBase(t.periodLimit, meta(t.token).decimals),
    period: t.periodDuration, remove: false, added: false,
  }));
  const [tokens, setTokens] = useState<DraftToken[]>(fromHard);
  const [extraMetas, setExtraMetas] = useState<Record<string, TokenMeta>>({});
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [added, setAdded] = useState<string[]>([]);
  const [newRecipient, setNewRecipient] = useState("");
  const [newToken, setNewToken] = useState("");
  const [expiry, setExpiry] = useState<number>(0);
  const [cooldown, setCooldown] = useState<number>(hard.minInterval);
  const [depositEth, setDepositEth] = useState("");
  const [problem, setProblem] = useState("");
  const key = JSON.stringify(hard) + Object.keys(metas).join();
  useEffect(() => {
    setTokens(fromHard()); setRemoved(new Set()); setAdded([]); setExpiry(0); setCooldown(hard.minInterval); setDepositEth("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const plan = useMemo((): { update: PolicyUpdate; summary: string[]; value: bigint } | { error: string } => {
   try {
    const update = policyUpdate();
    const summary: string[] = [];
    for (const d of tokens) {
      const m = meta(d.token, extraMetas);
      const current = hard.tokens.find((t) => t.token === d.token);
      if (d.remove) {
        if (current) { update.disableTokens.push(d.token); summary.push(`Disable ${m.symbol}`); }
        continue;
      }
      const maxPerTx = toBase(d.maxPerTx, m.decimals, `${m.symbol} per payment`);
      const periodLimit = toBase(d.periodLimit, m.decimals, `${m.symbol} per period`);
      if (maxPerTx > periodLimit) throw new Error(`${m.symbol}: per payment cannot be more than per period.`);
      if (!current || BigInt(current.maxPerTx) !== maxPerTx || BigInt(current.periodLimit) !== periodLimit || current.periodDuration !== d.period) {
        update.setLimits.push({ token: d.token, maxPerTx, periodLimit, periodDuration: BigInt(d.period) });
        summary.push(`${current ? "Set" : "Add"} ${m.symbol}: ${amount(maxPerTx, m)} per payment, ${amount(periodLimit, m)} per ${duration(d.period)}`);
      }
    }
    for (const r of added) { update.addRecipients.push(r); summary.push(`Allow ${short(r)}`); }
    for (const r of removed) { update.removeRecipients.push(r); summary.push(`Remove ${short(r)}`); }
    if (expiry) { update.expiry = BigInt(Math.floor(Date.now() / 1000) + expiry); summary.push(`Valid until ${new Date(Number(update.expiry) * 1000).toLocaleDateString()}`); }
    if (cooldown !== hard.minInterval) { update.changeMinInterval = true; update.minInterval = BigInt(cooldown); summary.push(`Same recipient again after ${duration(cooldown)}`); }
    const value = depositEth.trim() ? toBase(depositEth, 18, "ETH to add", true) : 0n;
    if (value > 0n) summary.push(`Add ${amount(value, nativeMeta(1))} to the vault`);
    return { update, summary, value };
   } catch (e) {
    return { error: (e as Error).message };
   }
  }, [tokens, added, removed, expiry, cooldown, depositEth, hard, extraMetas]); // eslint-disable-line react-hooks/exhaustive-deps

  const computed = "error" in plan ? undefined : plan;
  const planError = "error" in plan ? plan.error : "";

  async function addToken() {
    setProblem("");
    try {
      const [address] = parseAddresses(newToken);
      if (!address) return;
      if (tokens.some((t) => t.token === address)) throw new Error("That token is already listed.");
      const m = await tokenMeta(address);
      setExtraMetas((x) => ({ ...x, [address]: m }));
      setTokens((all) => [...all, { token: address, maxPerTx: "", periodLimit: "", period: 86_400, remove: false, added: true }]);
      setNewToken("");
    } catch (e) { setProblem(describe(e)); }
  }

  function addRecipient() {
    setProblem("");
    try {
      const list = parseAddresses(newRecipient).filter((r) => !hard.recipients.includes(r) && !added.includes(r));
      if (list.includes(executor.toLowerCase())) throw new Error("The executor can never be a recipient.");
      setAdded([...added, ...list]);
      setNewRecipient("");
    } catch (e) { setProblem((e as Error).message); }
  }

  const changes = computed?.summary ?? [];
  return (
    <div className="autopay-form">
      <p className="muted">Edit anything below, then sign <strong>once</strong>. Only your wallet can make these changes.</p>

      <div className="autopay-rows">
        {tokens.map((d, i) => {
          const m = meta(d.token, extraMetas);
          const set = (change: Partial<DraftToken>) => setTokens((all) => all.map((x, j) => (j === i ? { ...x, ...change } : x)));
          return (
            <div className={`autopay-row ${d.remove ? "removed" : ""}`} key={d.token}>
              <span className="autopay-token">{m.symbol}{d.added && <small> new</small>}</span>
              <label>Per payment<input inputMode="decimal" value={d.maxPerTx} disabled={d.remove} onChange={(e) => set({ maxPerTx: e.target.value })} /></label>
              <label>Per period<input inputMode="decimal" value={d.periodLimit} disabled={d.remove} onChange={(e) => set({ periodLimit: e.target.value })} /></label>
              <label>Period
                <select value={d.period} disabled={d.remove} onChange={(e) => set({ period: Number(e.target.value) })}>
                  {[...new Set([d.period, ...PERIODS.map((p) => p.seconds)])].map((s) => <option key={s} value={s}>{duration(s)}</option>)}
                </select>
              </label>
              <button type="button" className="text-button" onClick={() => (d.added ? setTokens((all) => all.filter((_, j) => j !== i)) : set({ remove: !d.remove }))}>
                {d.remove ? "Keep" : "Remove"}
              </button>
            </div>
          );
        })}
      </div>
      <div className="autopay-inline">
        <input value={newToken} onChange={(e) => setNewToken(e.target.value)} placeholder="Add an ERC-20 token (address)" aria-label="Token address" />
        <button type="button" onClick={() => void addToken()}>Add token</button>
      </div>

      <div className="autopay-chips" role="group" aria-label="Recipients">
        <span className="autopay-label">Who may be paid</span>
        {hard.recipients.map((r) => {
          const off = removed.has(r);
          return (
            <button type="button" key={r} className={`autopay-chip ${off ? "" : "on"}`} title={r} aria-pressed={!off} onClick={() => {
              const next = new Set(removed);
              if (off) next.delete(r); else next.add(r);
              setRemoved(next);
            }}>{short(r)} {off ? "↺" : "×"}</button>
          );
        })}
        {added.map((r) => (
          <button type="button" key={r} className="autopay-chip on added" title={r} onClick={() => setAdded(added.filter((x) => x !== r))}>{short(r)} ×</button>
        ))}
      </div>
      <div className="autopay-inline">
        <input value={newRecipient} onChange={(e) => setNewRecipient(e.target.value)} placeholder="Allow addresses (space or comma separated)" aria-label="Recipients to allow" />
        <button type="button" onClick={addRecipient}>Allow</button>
      </div>

      <div className="autopay-grid2">
        <label className="autopay-field">Valid until
          <select value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>
            <option value={0}>Keep ({new Date(hard.expiry * 1000).toLocaleDateString()})</option>
            {VALIDITY.map((v) => <option key={v.seconds} value={v.seconds}>{v.label} from now</option>)}
          </select>
        </label>
        <label className="autopay-field">Same recipient again after
          <select value={cooldown} onChange={(e) => setCooldown(Number(e.target.value))}>
            {[...new Set([hard.minInterval, ...COOLDOWNS.map((c) => c.seconds)])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{duration(s)}</option>)}
          </select>
        </label>
        <label className="autopay-field">Also add ETH to the vault (optional)
          <input inputMode="decimal" value={depositEth} onChange={(e) => setDepositEth(e.target.value)} placeholder="0" />
        </label>
      </div>

      <div className="autopay-review">
        <strong>{changes.length ? `${changes.length} change${changes.length === 1 ? "" : "s"}, 1 transaction` : "No changes yet"}</strong>
        {changes.length > 0 && <ul>{changes.map((c) => <li key={c}>{c}</li>)}</ul>}
      </div>
      <div className="autopay-actions">
        <button type="button" className="primary" disabled={busy || !computed || changes.length === 0}
          onClick={() => computed && onSign(computed.update, computed.value || undefined, computed.summary)}>Sign 1 transaction</button>
      </div>
      {(planError || problem) && <p className="notice warn" role="alert">{planError || problem}</p>}
    </div>
  );
}

// ── Funds ────────────────────────────────────────────────────────────────────

function Funds({ hard, metas, busy, chainId, executorBalance, executorMin, onDeposit, onWithdraw, onGas, onRevoke, onStop }: {
  hard: HardPolicy; metas: Record<string, TokenMeta>; busy: boolean; chainId: number;
  executorBalance: string | null; executorMin: string | null;
  onDeposit: (token: string, base: bigint) => void; onWithdraw: (token: string, base: bigint) => void;
  onGas: (base: bigint) => void; onRevoke: () => void; onStop: () => void;
}) {
  const [token, setToken] = useState(hard.tokens[0]?.token ?? NATIVE);
  const [value, setValue] = useState("");
  const [gas, setGas] = useState("0.005");
  const [problem, setProblem] = useState("");
  const meta = (t: string) => metas[t] ?? nativeMeta(chainId);
  const holding = hard.tokens.some((t) => BigInt(t.balance) > 0n);
  const guard = (fn: () => void) => { setProblem(""); try { fn(); } catch (e) { setProblem((e as Error).message); } };
  const low = executorBalance !== null && executorMin !== null && BigInt(executorBalance) < BigInt(executorMin);

  return (
    <div className="autopay-form">
      <h4>Vault balance</h4>
      <div className="autopay-inline">
        <select value={token} onChange={(e) => setToken(e.target.value)} aria-label="Token">
          {hard.tokens.map((t) => <option key={t.token} value={t.token}>{meta(t.token).symbol} · {amount(t.balance, meta(t.token))}</option>)}
        </select>
        <input inputMode="decimal" placeholder="Amount" value={value} onChange={(e) => setValue(e.target.value)} />
        <button type="button" disabled={busy} onClick={() => guard(() => onDeposit(token, toBase(value, meta(token).decimals, "Amount")))}>Deposit</button>
        <button type="button" disabled={busy} onClick={() => guard(() => onWithdraw(token, toBase(value, meta(token).decimals, "Amount")))}>Withdraw</button>
      </div>
      {token !== NATIVE && <p className="muted">Token deposits need two prompts: approve, then deposit.</p>}

      <h4>Executor gas</h4>
      <p className={low ? "notice warn" : "muted"}>
        {amount(executorBalance, nativeMeta(chainId))} now{executorMin ? `; about ${amount(executorMin, nativeMeta(chainId))} per payment at today's gas price` : ""}.
        It only pays network fees, never your payments.
      </p>
      <div className="autopay-inline">
        <input inputMode="decimal" value={gas} onChange={(e) => setGas(e.target.value)} aria-label="Gas top-up" />
        <button type="button" className={low ? "primary" : ""} disabled={busy} onClick={() => guard(() => onGas(toBase(gas, 18, "Gas top-up")))}>Top up</button>
      </div>

      <div className="autopay-danger">
        <h4>Stop</h4>
        {holding ? (
          <>
            <p>Revoking turns the vault off for this device and sends everything in it back to your wallet, in one transaction. You can restart it later.</p>
            <button type="button" className="danger-button" disabled={busy} onClick={onRevoke}>Revoke and withdraw everything</button>
          </>
        ) : (
          <>
            <p>The vault is empty, so there is nothing to withdraw. Stop using it here for free; you can restart it later.</p>
            <button type="button" disabled={busy} onClick={onStop}>Stop using this vault</button>
          </>
        )}
      </div>
      {problem && <p className="notice warn" role="alert">{problem}</p>}
    </div>
  );
}

// ── Activity ─────────────────────────────────────────────────────────────────

function Activity({ api, chainId, results, metas }: { api: AutopayApi; chainId: number; results: AutopayReport[]; metas: Record<string, TokenMeta> }) {
  const [events, setEvents] = useState<VaultEvent[]>();
  const [audit, setAudit] = useState<AuditRow[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    Promise.all([api.events(chainId), api.audit(chainId, 50)])
      .then(([e, a]) => { if (alive) { setEvents(e); setAudit(a); } })
      .catch((e: unknown) => { if (alive) setError(describe(e)); });
    return () => { alive = false; };
  }, [api, chainId]);
  const text = (e: VaultEvent) => {
    const a = e.args as Record<string, string>;
    const m = metas[(a.token ?? "").toLowerCase()];
    switch (e.event) {
      case "Executed": return `Paid ${amount(a.amount, m)} to ${short(a.to)}`;
      case "Deposited": return `Deposit ${amount(a.amount, m)}`;
      case "Withdrawn": return `Withdrew ${amount(a.amount, m)}`;
      case "TokenLimitsSet": return `${m?.symbol ?? short(a.token)} limits: ${amount(a.maxPerTx, m)} per payment, ${amount(a.periodLimit, m)} per period`;
      case "TokenDisabled": return `Disabled ${m?.symbol ?? short(a.token)}`;
      case "RecipientAdded": return `Allowed ${short(a.recipient)}`;
      case "RecipientRemoved": return `Removed ${short(a.recipient)}`;
      case "ExpirySet": return `Valid until ${when(Number(a.expiry))}`;
      case "MinIntervalSet": return `Cooldown ${duration(Number(a.minInterval))}`;
      case "ExecutorSet": return /^0x0{40}$/.test(a.executor ?? "") ? "Executor removed" : `Executor set to ${short(a.executor)}`;
      case "ActiveSet": return String(a.active) === "true" ? "Turned on" : "Turned off";
      case "Configured": return "Vault created";
      case "Revoked": return "Revoked";
      default: return e.event;
    }
  };
  return (
    <div className="autopay-form">
      <h4>Payments</h4>
      {results.length === 0 ? <p className="muted">No Autopay payments yet.</p> : (
        <ul className="autopay-list">{results.map((r) => (
          <li key={r.ticketId}><span className={`badge ${r.status === "succeeded" ? "green" : r.status === "running" ? "amber" : "red"}`}>{r.status}</span> {r.headline}</li>
        ))}</ul>
      )}
      <h4>On chain</h4>
      {events === undefined ? <p className="muted">Loading…</p> : events.length === 0 ? <p className="muted">No events.</p> : (
        <ul className="autopay-list">{events.map((e, i) => <li key={`${e.txHash}-${i}`}>{text(e)} <small>block {e.blockNumber}</small></li>)}</ul>
      )}
      <h4>On this device</h4>
      {audit === undefined ? <p className="muted">Loading…</p> : (
        <ul className="autopay-list">{audit.map((a, i) => (
          <li key={i}><small>{new Date(a.createdAt).toLocaleString()}</small> {a.action.replace(/_/g, " ")}: {a.outcome.replace(/_/g, " ")}</li>
        ))}</ul>
      )}
      {error && <p className="notice warn">{error}</p>}
    </div>
  );
}
