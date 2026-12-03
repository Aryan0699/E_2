import { useState } from "react";
import type { Abi, Address } from "viem";

import { appConfig } from "../../config/env";
import type { AutopayApi } from "./api";
import {
  COOLDOWNS, NATIVE, PERIODS, VALIDITY, amount, chainName, describe, nativeMeta, parseAddresses, policyUpdate, short, toBase,
  type TokenMeta,
} from "./format";
import { useVaultWallet } from "./useVaultWallet";

interface Row {
  readonly meta: TokenMeta;
  maxPerTx: string;
  periodLimit: string;
  deposit: string;
}

type Phase = "choose" | "form" | "review" | "running";

/**
 * First-time setup for one network. Everything that grants authority happens in the user's own wallet:
 *   1. deploy the vault (owner = this wallet), with the hard policy and the ETH deposit, in ONE transaction;
 *   2. token deposits (approve + deposit per token);
 *   3. a little ETH for the local executor's gas (it never holds the user's funds).
 * The server only creates the executor key and then verifies the deployed contract.
 */
export function AutopaySetup({ api, abi, defaultChainId, previousVaults, onDone, onCancel }: {
  api: AutopayApi;
  abi: Abi | undefined;
  defaultChainId: number;
  /** Vaults the user owns here that this device stopped using: offered for a one-transaction restart. */
  previousVaults: readonly string[];
  onDone: (chainId: number) => void;
  onCancel: () => void;
}) {
  const [chainId, setChainId] = useState(defaultChainId);
  const wallet = useVaultWallet(chainId);
  const [rows, setRows] = useState<Row[]>([{ meta: nativeMeta(defaultChainId), maxPerTx: "0.01", periodLimit: "0.05", deposit: "0.05" }]);
  const [newToken, setNewToken] = useState("");
  const [recipients, setRecipients] = useState("");
  const [period, setPeriod] = useState<number>(86_400);
  const [cooldown, setCooldown] = useState<number>(3_600);
  const [validity, setValidity] = useState<number>(7 * 86_400);
  const [gas, setGas] = useState("0.005");
  const [phase, setPhase] = useState<Phase>(previousVaults.length ? "choose" : "form");
  const [progress, setProgress] = useState<string[]>([]);
  const [error, setError] = useState("");

  const log = (line: string) => setProgress((p) => [...p, line]);
  const update = (index: number, change: Partial<Row>) => setRows((all) => all.map((r, i) => (i === index ? { ...r, ...change } : r)));

  const changeChain = (id: number) => {
    setChainId(id);
    setRows((all) => all.filter((r) => r.meta.address === NATIVE).map((r) => ({ ...r, meta: nativeMeta(id) })));
  };

  async function addToken() {
    setError("");
    try {
      const [address] = parseAddresses(newToken);
      if (!address) return;
      if (rows.some((r) => r.meta.address === address)) throw new Error("That token is already in the list.");
      const meta = await wallet.tokenMeta(address);
      setRows((all) => [...all, { meta, maxPerTx: "", periodLimit: "", deposit: "" }]);
      setNewToken("");
    } catch (e) {
      setError(describe(e));
    }
  }

  /** Everything the contract will be created with, in base units. Throws a readable error. */
  function plan() {
    const list = parseAddresses(recipients);
    if (list.length === 0) throw new Error("Add at least one recipient Autopay may pay.");
    if (rows.length === 0) throw new Error("Enable at least one token.");
    const tokens = rows.map((r) => {
      const maxPerTx = toBase(r.maxPerTx, r.meta.decimals, `${r.meta.symbol} max per payment`);
      const periodLimit = toBase(r.periodLimit, r.meta.decimals, `${r.meta.symbol} limit per period`);
      if (maxPerTx > periodLimit) throw new Error(`${r.meta.symbol}: the per-payment cap cannot be above the period limit.`);
      const deposit = r.deposit.trim() ? toBase(r.deposit, r.meta.decimals, `${r.meta.symbol} deposit`, true) : 0n;
      return { row: r, maxPerTx, periodLimit, deposit };
    });
    const gasWei = gas.trim() ? toBase(gas, 18, "Executor gas", true) : 0n;
    const expiry = Math.floor(Date.now() / 1000) + validity;
    return { list, tokens, gasWei, expiry };
  }

  function review() {
    setError("");
    try {
      plan();
      setPhase("review");
    } catch (e) {
      setError(describe(e));
    }
  }

  async function confirm() {
    setError("");
    setProgress([]);
    setPhase("running");
    try {
      if (!abi) throw new Error("The vault ABI is not loaded yet. Try again.");
      const p = plan();
      const native = p.tokens.find((t) => t.row.meta.address === NATIVE);
      log("Creating this device's executor key (gas only, holds none of your funds)…");
      const prepared = await api.prepare({
        chainId, expiry: p.expiry, minInterval: cooldown, recipients: p.list, depositWei: (native?.deposit ?? 0n).toString(),
        tokens: p.tokens.map((t) => ({ token: t.row.meta.address, maxPerTx: t.maxPerTx.toString(), periodLimit: t.periodLimit.toString(), periodDuration: period })),
      });
      log("Deploy your vault: confirm in your wallet (one transaction: contract + limits + ETH deposit).");
      const deployed = await wallet.sendTx({ data: prepared.deploy.data, value: BigInt(prepared.deploy.value) });
      log("Checking the deployed contract on chain…");
      const status = await api.confirm({ chainId, txHash: deployed.hash });
      const vault = status.vault?.vaultAddress as Address;
      for (const t of p.tokens) {
        if (t.row.meta.address === NATIVE || t.deposit === 0n) continue;
        log(`Deposit ${amount(t.deposit, t.row.meta)}: approve, then deposit (two wallet prompts).`);
        await wallet.deposit(vault, abi, t.row.meta.address, t.deposit);
      }
      if (p.gasWei > 0n) {
        log(`Send ${amount(p.gasWei, nativeMeta(chainId))} to the executor for network fees (second prompt).`);
        try {
          await wallet.sendTx({ to: prepared.executorAddress, value: p.gasWei });
        } catch (e) {
          // The vault exists and is verified; without gas it simply shows "Needs gas" with a top-up button.
          log(`Gas top-up skipped (${describe(e)}) You can top it up from the Autopay page.`);
        }
      }
      await api.sync(chainId);
      log("Done. Autopay is on for this network.");
      onDone(chainId);
    } catch (e) {
      setError(describe(e));
      setPhase("review");
    }
  }

  /** Restart an existing vault: new local executor, set on the vault (+ activate) in one owner transaction. */
  async function restart(vault: string) {
    setError("");
    setProgress([]);
    setPhase("running");
    try {
      if (!abi) throw new Error("The vault ABI is not loaded yet. Try again.");
      const gasWei = gas.trim() ? toBase(gas, 18, "Executor gas", true) : 0n;
      log("Creating this device's new executor key…");
      const { executorAddress } = await api.reuse(chainId, vault);
      log("Turn the vault back on with the new executor: confirm in your wallet (one transaction).");
      await wallet.call(vault as Address, abi, "updatePolicy", [policyUpdate({ executor: executorAddress, active: 1 })]);
      if (gasWei > 0n) {
        log(`Send ${amount(gasWei, nativeMeta(chainId))} to the executor for network fees.`);
        await wallet.sendTx({ to: executorAddress, value: gasWei });
      }
      log("Checking the vault on chain…");
      await api.confirm({ chainId, vaultAddress: vault });
      onDone(chainId);
    } catch (e) {
      setError(describe(e));
      setPhase("choose");
    }
  }

  const disabled = phase === "running" || wallet.busy;
  return (
    <div className="autopay-card autopay-setup">
      <div className="autopay-card-head">
        <h3>{phase === "choose" ? "Turn Autopay on" : "Set up Autopay"}</h3>
        {phase !== "running" && <button type="button" className="text-button" onClick={onCancel}>Cancel</button>}
      </div>
      {phase === "choose" && (
        <>
          <p>You already own {previousVaults.length === 1 ? "a vault" : "vaults"} on {chainName(chainId)}. Restarting keeps its address and rules and takes one transaction; a new vault starts fresh.</p>
          {previousVaults.map((v) => (
            <div className="autopay-option" key={v}>
              <div><strong>Restart vault {short(v)}</strong><small>Sets a new executor for this device and turns it back on.</small></div>
              <button type="button" className="primary" disabled={disabled} onClick={() => void restart(v)}>Restart</button>
            </div>
          ))}
          <label className="autopay-field">
            ETH for the executor's network fees ({nativeMeta(chainId).symbol})
            <input inputMode="decimal" value={gas} onChange={(e) => setGas(e.target.value)} />
          </label>
          <div className="autopay-option">
            <div><strong>Create a new vault</strong><small>Choose recipients and limits from scratch.</small></div>
            <button type="button" disabled={disabled} onClick={() => setPhase("form")}>New vault</button>
          </div>
        </>
      )}
      {phase === "form" && (
        <>
          <p>
            Autopay pays <strong>only the recipients you list</strong>, from a vault contract <strong>your wallet deploys and owns</strong>,
            within limits the contract enforces. You can tighten, pause or revoke it any time.
          </p>
          <div className="autopay-limits">
            <label>
              Network
              <select value={chainId} onChange={(e) => changeChain(Number(e.target.value))} disabled={disabled}>
                {appConfig.chains.map((c) => <option key={c.id} value={c.id}>{c.name}{c.id === defaultChainId ? " (connected)" : ""}</option>)}
              </select>
            </label>
            <label>
              Limit period
              <select value={period} onChange={(e) => setPeriod(Number(e.target.value))}>
                {PERIODS.map((p) => <option key={p.seconds} value={p.seconds}>{p.label}</option>)}
              </select>
            </label>
            <label>
              Wait before paying the same recipient again
              <select value={cooldown} onChange={(e) => setCooldown(Number(e.target.value))}>
                {COOLDOWNS.map((c) => <option key={c.seconds} value={c.seconds}>{c.label}</option>)}
              </select>
            </label>
            <label>
              Valid for
              <select value={validity} onChange={(e) => setValidity(Number(e.target.value))}>
                {VALIDITY.map((v) => <option key={v.seconds} value={v.seconds}>{v.label}</option>)}
              </select>
            </label>
          </div>

          <table className="autopay-table">
            <thead><tr><th>Token</th><th>Max per payment</th><th>Max per period</th><th>Deposit now</th><th /></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.meta.address}>
                  <td>{r.meta.symbol}</td>
                  <td><input aria-label={`${r.meta.symbol} max per payment`} inputMode="decimal" value={r.maxPerTx} onChange={(e) => update(i, { maxPerTx: e.target.value })} /></td>
                  <td><input aria-label={`${r.meta.symbol} max per period`} inputMode="decimal" value={r.periodLimit} onChange={(e) => update(i, { periodLimit: e.target.value })} /></td>
                  <td><input aria-label={`${r.meta.symbol} deposit`} inputMode="decimal" value={r.deposit} onChange={(e) => update(i, { deposit: e.target.value })} placeholder="0" /></td>
                  <td><button type="button" className="text-button" onClick={() => setRows((all) => all.filter((_, j) => j !== i))}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="emergency-row">
            <input value={newToken} onChange={(e) => setNewToken(e.target.value)} placeholder="ERC-20 token address (e.g. USDC)" aria-label="Token address" />
            <button type="button" onClick={() => void addToken()}>Add token</button>
          </div>

          <label className="autopay-field">
            Recipients Autopay may pay (one address per line)
            <textarea rows={3} value={recipients} onChange={(e) => setRecipients(e.target.value)} placeholder="0x…" />
          </label>
          <label className="autopay-field">
            ETH for the executor's gas ({nativeMeta(chainId).symbol}; it only pays fees, never your payments)
            <input inputMode="decimal" value={gas} onChange={(e) => setGas(e.target.value)} />
          </label>
          <button type="button" className="primary" onClick={review}>Review</button>
        </>
      )}

      {(phase === "review" || phase === "running") && (() => {
        let p: ReturnType<typeof plan> | undefined;
        try { p = plan(); } catch { p = undefined; }
        return p && (
          <div className="autopay-review">
            <h3>What your wallet will sign on {chainName(chainId)}</h3>
            <ul>
              <li>Deploy your Autopay vault. <strong>Owner: your connected wallet.</strong> Only it can change limits, add recipients, withdraw or revoke.</li>
              <li>Recipients: {p.list.map((r) => <code key={r}>{r}</code>)}</li>
              {p.tokens.map((t) => (
                <li key={t.row.meta.address}>
                  {t.row.meta.symbol}: at most {amount(t.maxPerTx, t.row.meta)} per payment and {amount(t.periodLimit, t.row.meta)} per {PERIODS.find((x) => x.seconds === period)?.label}
                  {t.deposit > 0n ? `; deposit ${amount(t.deposit, t.row.meta)}` : ""}
                </li>
              ))}
              <li>Same recipient at most once per {COOLDOWNS.find((c) => c.seconds === cooldown)?.label.toLowerCase()}; expires {new Date(p.expiry * 1000).toLocaleString()}.</li>
              <li>Executor gas: {amount(p.gasWei, nativeMeta(chainId))}.</li>
            </ul>
            <p className="notice">Swaps, approvals and other contract calls are never paid by Autopay: they always ask your wallet.</p>
            <div className="emergency-row">
              <button type="button" className="primary" disabled={disabled} onClick={() => void confirm()}>Deploy and turn on</button>
              <button type="button" disabled={disabled} onClick={() => setPhase("form")}>Back</button>
            </div>
          </div>
        );
      })()}

      {progress.length > 0 && <ol className="autopay-progress">{progress.map((line, i) => <li key={i}>{line}</li>)}</ol>}
      {error && <p className="notice warn" role="alert">{error}</p>}
    </div>
  );
}
