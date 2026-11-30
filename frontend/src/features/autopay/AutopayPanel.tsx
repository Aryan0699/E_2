import { useCallback, useEffect, useMemo, useState } from "react";
import { formatEther, parseEther } from "viem";
import { useSendTransaction, useSignMessage } from "wagmi";

import { useAuthSession } from "../auth/useAuthSession";
import { AutopayApiError, createAutopayApi, type AutopayReport, type AutopayStatus } from "./api";
import { getAutopaySessionId, isAutopaySessionId, onAutopaySessionId, setAutopaySessionId } from "./sessionId";
import { pollAutopay, readAutopay, type AutopaySnapshot } from "./polling";

const HOURS = [1, 4, 12, 24] as const;
const REVEAL_VISIBLE_MS = 60_000;

const eth = (wei: string | null | undefined) => (wei == null ? "-" : `${formatEther(BigInt(wei))} ETH`);
const signedEth = (wei: string) => {
  const value = BigInt(wei);
  return `${value > 0n ? "+" : value < 0n ? "−" : ""}${formatEther(value < 0n ? -value : value)} ETH`;
};
const short = (value: string) => (value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value);

/**
 * Autopay mode. Turning it on asks for a passphrase and gives a session id (shown once). While this tab holds that id,
 * it is sent only with chat requests explicitly selecting Autopay; their checked transactions use the autopay wallet
 * without a wallet prompt, within the budget set here. Each one gets a result card below.
 */
export function AutopayPanel() {
  const auth = useAuthSession();
  const session = auth.session;
  const chainId = session?.chainId;
  const api = useMemo(() => (session ? createAutopayApi(session.token) : undefined), [session]);
  const { signMessageAsync } = useSignMessage();
  const send = useSendTransaction();

  const [status, setStatus] = useState<AutopayStatus>();
  const [results, setResults] = useState<AutopayReport[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [budget, setBudget] = useState("0.02");
  const [maxTx, setMaxTx] = useState("0.005");
  const [hours, setHours] = useState<(typeof HOURS)[number]>(4);
  const [fund, setFund] = useState("0.02");
  const [held, setHeld] = useState(getAutopaySessionId);
  const [fresh, setFresh] = useState<string>();
  const [pasted, setPasted] = useState("");
  const [revealed, setRevealed] = useState<string>();

  useEffect(() => onAutopaySessionId(setHeld), []);

  const acceptSnapshot = useCallback(({ status, results }: AutopaySnapshot) => {
    setStatus(status);
    setResults(results);
    setError("");
    if (!status.enabled) setAutopaySessionId(undefined);
  }, []);

  const refresh = useCallback(async () => {
    if (!api || chainId === undefined) return;
    try {
      acceptSnapshot(await readAutopay(api, chainId));
    } catch (e) {
      setError(describe(e));
    }
  }, [api, chainId, acceptSnapshot]);

  useEffect(() => {
    setStatus(undefined);
    setResults([]);
    setError("");
    if (!api || chainId === undefined) return;
    return pollAutopay(api, chainId, acceptSnapshot, (error) => setError(describe(error)));
  }, [api, chainId, acceptSnapshot]);

  useEffect(() => {
    if (!revealed) return;
    const timer = setTimeout(() => setRevealed(undefined), REVEAL_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [revealed]);

  if (!session || !api || chainId === undefined) return <p className="notice">Sign in with your wallet to use autopay.</p>;
  if (status?.available === false) return <p className="notice">Autopay is disabled on this server.</p>;

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const firstTime = !status?.hasPassphrase;
  const needPassphrase = () => {
    if (!passphrase) throw new Error("Enter your autopay passphrase.");
  };

  const turnOn = () =>
    run(async () => {
      needPassphrase();
      if (firstTime && passphrase !== confirmPassphrase) throw new Error("The two passphrases do not match.");
      const result = await api.enable({
        chainId,
        passphrase,
        budgetWei: parseEther(budget).toString(),
        maxTxWei: parseEther(maxTx).toString(),
        durationMs: hours * 60 * 60_000,
      });
      setAutopaySessionId(result.sessionId);
      setFresh(result.sessionId);
      setPassphrase("");
      setConfirmPassphrase("");
    });

  const turnOff = () =>
    run(async () => {
      await api.disable(chainId);
      setAutopaySessionId(undefined);
      setFresh(undefined);
    });

  const usePasted = () => {
    if (!isAutopaySessionId(pasted)) return setError("That is not an autopay session id (it starts with aps_).");
    setAutopaySessionId(pasted.trim());
    setPasted("");
    setError("");
  };

  const reveal = () =>
    run(async () => {
      needPassphrase();
      const challenge = await api.revealChallenge(chainId);
      const signature = await signMessageAsync({ message: challenge.message });
      const { privateKey } = await api.reveal(challenge.challengeId, signature, passphrase);
      setRevealed(privateKey);
      setPassphrase("");
    });

  const withdraw = () =>
    run(async () => {
      needPassphrase();
      await api.withdraw(chainId, passphrase);
      setAutopaySessionId(undefined);
      setPassphrase("");
    });

  const fundWallet = () =>
    run(async () => {
      if (!status?.address) return;
      await send.mutateAsync({ to: status.address, value: parseEther(fund), chainId });
    });

  return (
    <div className="autopay-panel">
      <div className="emergency-row">
        <span className={`badge badge-${status?.enabled ? (held ? "green" : "amber") : "amber"}`}>
          {!status?.enabled ? "Autopay off" : held ? "Autopay on in this tab" : "Autopay on: enter the session id to use it here"}
        </span>
        {status?.enabled && (
          <button className="danger-button" disabled={busy} onClick={turnOff}>Turn off autopay</button>
        )}
      </div>

      {!status?.enabled && (
        <div className="autopay-limits">
          <label>
            {firstTime ? "Choose a passphrase (12+ characters)" : "Autopay passphrase"}{" "}
            <input type="password" autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
          </label>
          {firstTime && (
            <label>
              Repeat it <input type="password" autoComplete="new-password" value={confirmPassphrase} onChange={(e) => setConfirmPassphrase(e.target.value)} />
            </label>
          )}
          <label>Total budget (ETH) <input value={budget} onChange={(e) => setBudget(e.target.value)} inputMode="decimal" /></label>
          <label>Max per transaction (ETH) <input value={maxTx} onChange={(e) => setMaxTx(e.target.value)} inputMode="decimal" /></label>
          <label>
            Stay on for{" "}
            <select value={hours} onChange={(e) => setHours(Number(e.target.value) as (typeof HOURS)[number])}>
              {HOURS.map((h) => <option key={h} value={h}>{h} hour{h === 1 ? "" : "s"}</option>)}
            </select>
          </label>
          {firstTime && <p className="notice warn">The passphrase cannot be recovered. Without it you can not turn autopay on again, export the key or withdraw.</p>}
          <button className="primary" disabled={busy || !status} onClick={turnOn}>Turn on autopay</button>
        </div>
      )}

      {fresh && (
        <div className="notice" role="status">
          <p>Your Autopay session ID is shown only now. This tab keeps it until you close it. In chat, switch the mode next to the send button to Autopay for each request you want it to handle.</p>
          <code style={{ wordBreak: "break-all", userSelect: "all" }}>{fresh}</code>{" "}
          <button onClick={() => void navigator.clipboard?.writeText(fresh)}>Copy</button>{" "}
          <button onClick={() => setFresh(undefined)}>Done</button>
        </div>
      )}

      {status?.enabled && !held && (
        <div className="emergency-row">
          <input value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="aps_…" aria-label="Autopay session id" />
          <button onClick={usePasted}>Use in this tab</button>
        </div>
      )}

      {status?.enabled && (
        <p>
          Spent {eth(status.spentWei)} of {eth(status.budgetWei)} ({eth(status.remainingWei)} left) · max {eth(status.maxTxWei)} per
          transaction · until {status.expiresAt ? new Date(status.expiresAt).toLocaleString() : "-"}
        </p>
      )}

      {status?.address && (
        <>
          <p>Autopay wallet: <code>{status.address}</code>. It only ever spends what you send to it.</p>
          <div className="emergency-row">
            <input value={fund} onChange={(e) => setFund(e.target.value)} inputMode="decimal" aria-label="Amount to fund (ETH)" />
            <button disabled={busy} onClick={fundWallet}>Fund from my wallet</button>
          </div>
          <div className="emergency-row">
            <input type="password" autoComplete="current-password" placeholder="Passphrase" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} aria-label="Autopay passphrase" />
            <button disabled={busy} onClick={withdraw}>Withdraw all to my wallet</button>
            <button disabled={busy} onClick={reveal}>Show private key</button>
          </div>
        </>
      )}

      {revealed && (
        <div className="notice warn" role="alert">
          <p>Anyone with this key can spend the autopay wallet. It is hidden again in a minute and never shown to the assistant.</p>
          <code style={{ wordBreak: "break-all", userSelect: "all" }}>{revealed}</code>
          <button onClick={() => setRevealed(undefined)}>Hide</button>
        </div>
      )}

      {error && <p className="notice warn">{error}</p>}

      {results.length > 0 && (
        <div className="autopay-results">
          <h3>Autopay transactions</h3>
          {results.map((report) => <ResultCard key={report.ticketId} report={report} />)}
        </div>
      )}
    </div>
  );
}

function ResultCard({ report }: { report: AutopayReport }) {
  const tone = report.status === "succeeded" ? "green" : report.status === "running" ? "blue" : "red";
  return (
    <details className="autopay-result" open={report.status !== "succeeded"}>
      <summary>
        <span className={`badge badge-${tone}`}>{report.status}</span> {report.headline}{" "}
        <small>{new Date(report.startedAt).toLocaleString()}</small>
      </summary>

      {report.failure && (
        <p className="notice warn">
          <strong>Why it {report.status === "declined" ? "was not sent" : "failed"}:</strong> {report.failure.reason}
          {report.failure.stepIndex != null && <> (step {report.failure.stepIndex})</>}
        </p>
      )}

      <table>
        <thead>
          <tr><th>Step</th><th>Attempted</th><th>Simulated</th><th>On chain</th></tr>
        </thead>
        <tbody>
          {report.steps.map((step) => (
            <tr key={step.stepIndex} className={`step-${step.outcome}`}>
              <td>{step.stepIndex}{step.kind ? ` · ${step.kind}` : ""}</td>
              <td>
                {eth(step.attempted.valueWei)} → <code title={step.attempted.to}>{short(step.attempted.to)}</code>
                {step.attempted.selector && <> · calls <code>{step.attempted.selector}</code></>}
              </td>
              <td>
                {step.simulated ? (
                  <>
                    {step.simulated.status}, {step.simulated.gasUsed} gas, balance {signedEth(step.simulated.nativeChangeWei)}
                    {step.simulated.tokenChanges.map((t) => (
                      <div key={t.token}>{t.symbol ?? short(t.token)} {t.change.startsWith("-") ? "" : "+"}{t.change}</div>
                    ))}
                  </>
                ) : "-"}
              </td>
              <td>
                {step.actual ? (
                  <>
                    {step.actual.status}
                    {step.actual.gasUsed && <>, {step.actual.gasUsed} gas</>}
                    {step.actual.chargedWei && <>, cost {eth(step.actual.chargedWei)}</>}
                    {step.actual.blockNumber && <>, block {step.actual.blockNumber}</>}
                    <div><code title={step.actual.txHash}>{short(step.actual.txHash)}</code></div>
                  </>
                ) : "not sent"}
                {step.reason && <div className="notice warn">{step.reason}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <p>
        Simulation predicted: balance {report.totals.simulatedNativeChangeWei ? signedEth(report.totals.simulatedNativeChangeWei) : "-"}, gas{" "}
        {eth(report.totals.simulatedGasCostWei)}
        {report.totals.simulatedTokenChanges.map((t) => <span key={t.token}> · {t.symbol ?? short(t.token)} {t.change}</span>)}
        <br />
        Actually charged: {eth(report.totals.chargedWei)} ({report.totals.gasUsed} gas)
        {report.budget && <> · budget left {eth(report.budget.remainingWei)}</>}
      </p>
    </details>
  );
}

function describe(error: unknown): string {
  if (error instanceof AutopayApiError) {
    const messages: Record<string, string> = {
      INVALID_INPUT: "Those limits are not allowed (the per-transaction limit must be within the budget, and both under the server's caps).",
      WEAK_PASSPHRASE: "Use a passphrase of at least 12 characters.",
      PASSPHRASE_INVALID: "Wrong passphrase.",
      PASSPHRASE_LOCKED: "Too many wrong passphrases. Wait 15 minutes and try again.",
      CHAIN_NOT_ALLOWED: "Autopay is not available on this network.",
      NOT_ENABLED: "Turn autopay on first.",
      SIGNATURE_INVALID: "The signature did not come from your signed-in wallet.",
      CHALLENGE_INVALID: "That request expired. Try again.",
      RATE_LIMITED: "Too many key exports this hour. Try again later.",
      INSUFFICIENT_BALANCE: "Nothing to withdraw beyond the network fee.",
      HTTP_404: "Autopay is unavailable on this server. Check the server configuration.",
      AUTOPAY_DISABLED: "Autopay is disabled on this server.",
      NOT_FOUND: "Autopay is unavailable on this server. Check the server configuration.",
      TOKEN_INVALID: "Your sign-in is no longer valid. Sign in again.",
      TOKEN_EXPIRED: "Your sign-in expired. Sign in again.",
    };
    return messages[error.code] ?? `Autopay request failed (${error.code}).`;
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}
