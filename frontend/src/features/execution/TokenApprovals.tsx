import { useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { erc20Abi, formatUnits } from 'viem';
import { useConnection, usePublicClient, useWriteContract } from 'wagmi';
import { sessionStore } from '../auth/session';
import { wagmiConfig } from '../wallet/wagmi';
import { transactionsService, type TokenApproval } from '../../services/transactionsService';
import { useResource } from '../../hooks/useResource';
import { Badge, CopyButton, ErrorState, Modal, shortAddress } from '../../components/common/UI';
type Feedback = { readonly kind: 'success' | 'error'; readonly message: string } | null;
export function TokenApprovals() { return wagmiConfig ? <TokenApprovalsWithWallet /> : null; }
const UNLIMITED_ALLOWANCE_THRESHOLD = 2n ** 255n;

function formatAllowance(entry: TokenApproval): { text: string; unlimited: boolean } {
  if (entry.allowance === null) return { text: "Could not read", unlimited: false };
  const raw = BigInt(entry.allowance);
  if (raw >= UNLIMITED_ALLOWANCE_THRESHOLD) {
    return { text: entry.symbol ? `Unlimited ${entry.symbol}` : "Unlimited", unlimited: true };
  }
  if (entry.decimals === null) {
    return { text: `${entry.allowance} base units`, unlimited: false };
  }
  const formatted = formatUnits(raw, entry.decimals);
  return { text: entry.symbol ? `${formatted} ${entry.symbol}` : formatted, unlimited: false };
}

function TokenApprovalsWithWallet() {
  const { data, error, loading, reload } = useResource(transactionsService.approvals);
  const connection = useConnection();
  const session = sessionStore.load();
  const client = usePublicClient({ chainId: session?.chainId });
  const { mutateAsync: writeContract } = useWriteContract();
  const [selected, setSelected] = useState<TokenApproval>();
  const [pending, setPending] = useState<{ approval: TokenApproval; hash: `0x${string}` }>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const matches = Boolean(data && connection.address?.toLowerCase() === data.account.toLowerCase()
    && connection.chainId === data.chainId);
  const rows = data?.approvals.filter((entry) => entry.allowance !== "0") ?? [];

  async function confirm(approval: TokenApproval, hash: `0x${string}`) {
    if (!client) throw new Error("Connect your wallet to check confirmation.");
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (receipt.status === "reverted") {
      setPending(undefined);
      throw new Error("Revocation reverted. Network gas was charged.");
    }
    const allowance = await client.readContract({
      address: approval.token, abi: erc20Abi, functionName: "allowance",
      args: [data!.account as `0x${string}`, approval.spender],
    });
    setPending(undefined);
    setFeedback(
      allowance === 0n
        ? { kind: "success", message: "Approval revoked. Allowance is zero." }
        : { kind: "error", message: "Transaction confirmed, but allowance is still active. Refresh to review it." },
    );
    await reload();
  }

  async function revoke() {
    if (!selected || !client || !matches || !data || pending || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const allowance = await client.readContract({
        address: selected.token, abi: erc20Abi, functionName: "allowance",
        args: [data.account as `0x${string}`, selected.spender],
      });
      if (allowance === 0n) {
        setSelected(undefined);
        setFeedback({ kind: "success", message: "This approval is already revoked." });
        await reload();
        return;
      }
      const hash = await writeContract({
        account: data.account as `0x${string}`, chainId: selected.chainId,
        address: selected.token, abi: erc20Abi, functionName: "approve",
        args: [selected.spender, 0n],
      });
      setPending({ approval: selected, hash });
      setSelected(undefined);
      setFeedback({ kind: "success", message: "Revocation submitted. Waiting for confirmation." });
      await confirm(selected, hash);
    } catch (error) {
      setFeedback({ kind: "error", message: error instanceof Error ? error.message : "Could not revoke this approval." });
    } finally { setBusy(false); }
  }

  async function checkPending() {
    if (!pending || busy || !matches) return;
    setBusy(true);
    try { await confirm(pending.approval, pending.hash); }
    catch (error) { setFeedback({ kind: "error", message: error instanceof Error ? error.message : "Could not check confirmation." }); }
    finally { setBusy(false); }
  }

  const selectedAllowance = selected ? formatAllowance(selected) : null;

  return <section className="card permission-card">
    <div className="permission-card-heading approval-card-header">
      <div>
        <h2>Token approvals</h2>
        <p>Approvals from recent confirmed transactions made through this app, for your signed-in wallet and chain. Allowances are checked on-chain; older approvals or approvals made elsewhere may be missing.</p>
      </div>
      <button type="button" className="approval-refresh-btn" disabled={loading || busy} onClick={reload}>
        <RefreshCw size={14} className={loading ? "spin" : ""} />
        Refresh approvals
      </button>
    </div>

    <div className="warning approval-banner">
      <AlertTriangle size={16} />
      <span>Revoking an approval costs network gas. Your wallet shows the fee before you sign.</span>
    </div>

    {loading ? <p className="permission-hint approval-status">Checking approvals on-chain…</p> : error ? <ErrorState error={error} retry={reload} /> : <>
      {!matches && <div className="warning approval-banner">
        <AlertTriangle size={16} />
        <span>Connect the signed-in wallet on chain {data?.chainId} to revoke approvals.</span>
      </div>}

      {rows.length === 0 ? (
        <div className="approval-empty">No active approvals found in this app's confirmed transactions.</div>
      ) : (
        <div className="approval-list">
          {rows.map((entry) => {
            const allowance = formatAllowance(entry);
            return <div className="approval-row" key={entry.token + entry.spender}>
              <div className="approval-main">
                <div className="approval-title-row">
                  <strong className="approval-token-name">{entry.symbol || shortAddress(entry.token)}</strong>
                  <Badge tone={entry.allowance === null ? "red" : allowance.unlimited ? "amber" : "blue"}>
                    {allowance.text}
                  </Badge>
                </div>
                <dl className="approval-meta">
                  <dt>Token</dt>
                  <dd>
                    <code title={entry.token}>{shortAddress(entry.token)}</code>
                    <CopyButton value={entry.token} />
                  </dd>
                  <dt>Spender</dt>
                  <dd>
                    <code title={entry.spender}>{shortAddress(entry.spender)}</code>
                    <CopyButton value={entry.spender} />
                  </dd>
                  <dt>Allowance</dt>
                  <dd>{allowance.text}</dd>
                </dl>
              </div>
              <div className="approval-actions">
                <button
                  type="button"
                  className="approval-revoke-btn"
                  disabled={!matches || busy || Boolean(pending) || entry.allowance === null}
                  onClick={() => setSelected(entry)}
                >
                  Revoke
                </button>
              </div>
            </div>;
          })}
        </div>
      )}
    </>}

    {pending && <div className="approval-pending">
      <div className="approval-pending-text">
        <span>Revocation submitted:</span>
        <code title={pending.hash}>{shortAddress(pending.hash)}</code>
        <CopyButton value={pending.hash} />
      </div>
      <button type="button" disabled={busy || !matches} onClick={() => void checkPending()}>
        {busy ? "Checking…" : "Check confirmation"}
      </button>
    </div>}

    {feedback && <p className={`permission-feedback approval-feedback ${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"}>{feedback.message}</p>}

    {selected && <Modal title="Revoke token approval" onClose={() => { if (!busy) setSelected(undefined); }}>
      <dl className="transaction-details">
        <dt>Token</dt>
        <dd className="address-line">
          {selected.symbol && <strong>{selected.symbol}</strong>}
          <code>{selected.token}</code>
          <CopyButton value={selected.token} />
        </dd>
        <dt>Spender</dt>
        <dd className="address-line">
          <code>{selected.spender}</code>
          <CopyButton value={selected.spender} />
        </dd>
        <dt>Current allowance</dt>
        <dd>{selectedAllowance?.text}</dd>
        <dt>New allowance</dt>
        <dd><Badge tone="green">0 (Revoked)</Badge></dd>
      </dl>
      <div className="warning">
        <AlertTriangle size={16} />
        <span>This sets the spender's allowance to zero. It costs network gas and takes effect after confirmation.</span>
      </div>
      <div className="modal-actions">
        <button type="button" disabled={busy} onClick={() => setSelected(undefined)}>Back</button>
        <button type="button" className="primary" disabled={busy || !matches || Boolean(pending)} onClick={() => void revoke()}>
          {busy ? "Waiting for wallet…" : "Revoke in wallet"}
        </button>
      </div>
    </Modal>}
  </section>;
}
