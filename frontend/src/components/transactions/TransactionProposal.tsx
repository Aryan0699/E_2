import { useState } from "react";
import {
  Clock,
  Send,
  ShieldCheck,
  Pencil,
  CheckCircle2,
  AlertTriangle,
} from "lucide-react";
import type { Proposal } from "../../types";
import {
  Badge,
  CopyButton,
  EthMark,
  ErrorState,
  Field,
  Modal,
  shortAddress,
} from "../common/UI";
import { walletService } from "../../services/walletService";
import { useApp } from "../../app/AppContext";
export function TransactionDetails({ proposal: p }: { proposal: Proposal }) {
  return (
    <dl className="transaction-details">
      <dt>Action</dt>
      <dd>{p.action}</dd>
      <dt>Amount</dt>
      <dd>
        {p.amount} {p.token}
      </dd>
      <dt>Recipient</dt>
      <dd>{p.recipient}</dd>
      <dt>Resolved address</dt>
      <dd className="address-line" title={p.address}>
        {shortAddress(p.address)} <CopyButton value={p.address} />
      </dd>
      <dt>Network</dt>
      <dd className="network-detail">
        <EthMark />
        {p.network}
        <small>Chain {p.chainId}</small>
      </dd>
      <dt>Estimated gas</dt>
      <dd>
        ≈ {p.gas} ETH <span>(≈ ${(p.gas * 3380).toFixed(2)})</span>
      </dd>
      {p.type === "approval" && (
        <>
          <dt>Token</dt>
          <dd>{p.token}</dd>
          <dt>Spender</dt>
          <dd>
            {shortAddress(p.spender || "")}{" "}
            <CopyButton value={p.spender || ""} />
          </dd>
          <dt>Allowance</dt>
          <dd className={p.unlimited ? "danger-text" : ""}>
            {p.unlimited ? "Unlimited allowance" : `${p.allowance} ${p.token}`}
          </dd>
        </>
      )}
      {p.type === "contract" && (
        <>
          <dt>Contract</dt>
          <dd>{shortAddress(p.contract || "")}</dd>
          <dt>Function</dt>
          <dd>
            <code>{p.functionName}</code>
          </dd>
          <dt>Arguments</dt>
          <dd>
            <code>{JSON.stringify(p.args)}</code>
          </dd>
          <dt>ETH value</dt>
          <dd>{p.amount} ETH</dd>
          <dt>Simulation</dt>
          <dd>{p.simulation}</dd>
        </>
      )}
      {p.type === "swap" && (
        <>
          <dt>Quote</dt>
          <dd>Backend quote required</dd>
          <dt>Slippage</dt>
          <dd>0.5% · indicative</dd>
        </>
      )}
      <dt className="total-debit">Total debit</dt>
      <dd className="total-debit">
        ≈ {p.token === "ETH" ? (p.amount + p.gas).toFixed(5) : p.amount}{" "}
        {p.token}
        {p.token === "ETH" ? (
          <span> (≈ ${((p.amount + p.gas) * 3380).toFixed(2)})</span>
        ) : (
          <span> + {p.gas} ETH gas</span>
        )}
      </dd>
    </dl>
  );
}
export function ReviewModal({
  proposal,
  onClose,
  onComplete,
}: {
  proposal: Proposal;
  onClose: () => void;
  onComplete: () => void;
}) {
  const { security, wallet } = useApp();
  const [step, setStep] = useState<"review" | "wallet" | "result">("review"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [accepted, setAccepted] = useState(false),
    [result, setResult] = useState(""),
    [resultSuccess, setResultSuccess] = useState(false),
    [resultHash, setResultHash] = useState("");
  const [key] = useState(() => crypto.randomUUID());
  async function proceed() {
    setBusy(true);
    setError("");
    try {
      if (step === "review") {
        await walletService.review(proposal.id);
        setStep("wallet");
      } else {
        const r = await walletService.requestSignature(proposal.id, key);
        setResult(r.text);
        setResultSuccess(r.success);
        setResultHash(r.hash || "");
        setStep("result");
        onComplete();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={
        step === "result"
          ? "Wallet result"
          : step === "wallet"
            ? "Continue to your wallet"
            : "Review transaction"
      }
      onClose={onClose}
    >
      {step === "result" ? (
        <div className="review-result">
          {resultSuccess ? (
            <CheckCircle2 size={40} />
          ) : (
            <ShieldCheck size={40} />
          )}
          <h3>
            {resultSuccess
              ? "Wallet request completed"
              : "Your authorization stays with you"}
          </h3>
          <p>{result}</p>
          {resultHash && <code className="break-all">{resultHash}</code>}
          <button className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      ) : (
        <>
          <div className="modal-note">
            <ShieldCheck size={19} />
            {step === "review"
              ? "Reviewing does not sign or broadcast this transaction."
              : "Your EOA wallet must ask you to approve the final signature."}
          </div>
          <TransactionDetails proposal={proposal} />
          {proposal.warnings?.map((w) => (
            <div className="warning" key={w}>
              <AlertTriangle size={18} />
              {w}
            </div>
          ))}
          {step === "review" && (
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={accepted}
                onChange={(e) => setAccepted(e.target.checked)}
              />
              I have checked the recipient, amount, and network.
            </label>
          )}
          {error && <ErrorState error={error} />}
          <div className="modal-actions">
            <button onClick={onClose}>Go back</button>
            <button
              className="primary"
              disabled={
                busy ||
                security.data?.paused ||
                !wallet.data?.connected ||
                (!accepted && step === "review")
              }
              onClick={proceed}
            >
              {busy
                ? "Please wait…"
                : step === "review"
                  ? "Confirm review"
                  : "Request wallet signature"}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
export function TransactionProposal({
  proposal,
  onUpdate,
}: {
  proposal: Proposal;
  onUpdate: (p: Proposal) => void;
}) {
  const { security, setPending } = useApp();
  const [review, setReview] = useState(false),
    [edit, setEdit] = useState(false),
    [cancel, setCancel] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const active =
    proposal.status === "pending" || proposal.status === "reviewed";
  const [amount, setAmount] = useState(String(proposal.amount));
  return (
    <>
      <article className="card transaction-card">
        <header>
          <div className="card-title">
            <span className="icon-tile">
              <Send size={23} />
            </span>
            <h2>Transaction Preview</h2>
          </div>
          <Badge tone={active ? "blue" : "muted"}>
            {active ? <Clock size={14} /> : <CheckCircle2 size={14} />}{" "}
            {active
              ? "Pending Approval"
              : proposal.status === "cancelled"
                ? "Cancelled"
                : proposal.status}
          </Badge>
        </header>
        <TransactionDetails proposal={proposal} />
        {proposal.warnings?.map((w) => (
          <div className="warning" key={w}>
            {w}
          </div>
        ))}
        <div className="transaction-actions">
          <button
            className="primary"
            disabled={!active || security.data?.paused}
            onClick={() => setReview(true)}
          >
            <ShieldCheck size={20} />
            Review &amp; Approve
          </button>
          <button
            disabled={!active}
            onClick={() => {
              setAmount(String(proposal.amount));
              setEdit(true);
            }}
          >
            <Pencil size={18} />
            Edit
          </button>
          {active && (
            <button
              className="text-button cancel-action"
              onClick={() => setCancel(true)}
            >
              Cancel
            </button>
          )}
        </div>
        {security.data?.paused && (
          <small className="proposal-caption">
            Agent paused · signing requests are blocked
          </small>
        )}
        {error && <ErrorState error={error} />}
      </article>
      {review && (
        <ReviewModal
          proposal={proposal}
          onClose={() => setReview(false)}
          onComplete={() => onUpdate({ ...proposal, status: "reviewed" })}
        />
      )}{" "}
      {edit && (
        <Modal title="Edit transaction" onClose={() => setEdit(false)}>
          <p className="muted">
            Changing an amount requires a new proposal and review.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setEdit(false);
              window.dispatchEvent(
                new CustomEvent("edit-proposal", {
                  detail: `${proposal.type === "approval" ? "Approve" : proposal.type === "contract" ? "Execute contract with" : proposal.type === "swap" ? "Swap" : "Send"} ${amount} ${proposal.token} to ${proposal.recipient}`,
                }),
              );
            }}
          >
            <Field label={`Amount (${proposal.token})`}>
              <input
                required
                type="number"
                min="0.000001"
                step="any"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </Field>
            <Field label="Recipient">
              <input readOnly value={proposal.recipient} />
            </Field>
            <button className="primary" type="submit">
              Prepare revised proposal
            </button>
          </form>
        </Modal>
      )}
      {cancel && (
        <Modal title="Cancel this proposal?" onClose={() => setCancel(false)}>
          <p>
            This removes the pending request. No transaction has been signed.
          </p>
          <div className="modal-actions">
            <button onClick={() => setCancel(false)}>Keep proposal</button>
            <button
              className="danger-button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await walletService.cancel(proposal.id);
                  onUpdate({ ...proposal, status: "cancelled" });
                  setPending(null);
                  setCancel(false);
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Cancelling…" : "Cancel proposal"}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
