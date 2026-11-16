import { useState } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  KeyRound,
  Layers,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Wallet as WalletIcon,
} from "lucide-react";
import { useApp } from "../../app/AppContext";
import { walletService } from "../../services/walletService";
import {
  CopyButton,
  EthMark,
  ErrorState,
  Loading,
  shortAddress,
} from "../common/UI";
import { ReviewModal } from "../transactions/TransactionProposal";
export function WalletSidebar({ mobile = false }: { mobile?: boolean }) {
  const { wallet, pending, security, setPage, restrictions, permissions } =
    useApp();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [review, setReview] = useState(false);
  const w = wallet.data;
  async function action(fn: () => ReturnType<typeof walletService.get>) {
    setBusy(true);
    setError("");
    try {
      wallet.setData(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <aside
      className={`wallet-sidebar ${mobile ? "show-mobile" : ""}`}
      aria-label="Connected wallet"
    >
      {wallet.loading ? (
        <Loading />
      ) : !w ? (
        <ErrorState
          error={wallet.error || "Wallet unavailable"}
          retry={wallet.reload}
        />
      ) : (
        <>
          <section className="card wallet-overview">
            <header>
              <div className="card-title">
                <WalletIcon size={24} />
                <h2>Wallet</h2>
              </div>
              <button
                className={`connection-status ${w.connected ? "connected" : ""}`}
                disabled={busy}
                title={
                  w.connected ? "Disconnect demo wallet" : "Connect wallet"
                }
                onClick={() =>
                  action(
                    w.connected
                      ? walletService.disconnect
                      : walletService.connect,
                  )
                }
              >
                <span className="tiny-dot" />
                {busy ? "Updating…" : w.connected ? "Connected" : "Connect"}
              </button>
            </header>
            {w.connected ? (
              <>
                <div className="wallet-field">
                  <span>Account</span>
                  <div className="wallet-account" title={w.address}>
                    {shortAddress(w.address)}
                    <CopyButton value={w.address} />
                  </div>
                </div>
                <div className="wallet-field">
                  <label htmlFor="wallet-network">Network</label>
                  <div className="network-select">
                    <EthMark />
                    <select
                      id="wallet-network"
                      value={w.network}
                      disabled={busy}
                      onChange={(e) =>
                        action(() => walletService.network(e.target.value))
                      }
                    >
                      <option>Ethereum Mainnet</option>
                      <option>Sepolia</option>
                    </select>
                  </div>
                </div>
                <div className="balance">
                  <span>Total Balance</span>
                  <strong>
                    {w.network === "Sepolia"
                      ? "Test network"
                      : w.balance.toLocaleString("en-US", {
                          style: "currency",
                          currency: "USD",
                        })}
                  </strong>
                  <span>
                    ≈ {w.tokens[0].amount}{" "}
                    {w.network === "Sepolia" ? "test " : ""}ETH
                  </span>
                </div>
              </>
            ) : (
              <div className="wallet-disconnected">
                <WalletIcon size={32} />
                <p>Connect your wallet to view balances and review actions.</p>
                <small>Demo connector · no private keys needed</small>
              </div>
            )}
            {error && <ErrorState error={error} />}
          </section>
          {w.connected && (
            <section className="card token-card" aria-label="Token balances">
              {w.tokens.map((t) => (
                <div className="token-row" key={t.symbol}>
                  <div className={`token-icon ${t.symbol.toLowerCase()}`}>
                    {t.symbol === "ETH" ? (
                      <EthMark />
                    ) : t.symbol === "USDC" ? (
                      "$"
                    ) : (
                      "Đ"
                    )}
                  </div>
                  <strong>{t.symbol}</strong>
                  <span>
                    {t.amount} {t.symbol}
                  </span>
                  <span>
                    {w.network === "Sepolia"
                      ? "Test"
                      : t.usd.toLocaleString("en-US", {
                          style: "currency",
                          currency: "USD",
                        })}
                  </span>
                </div>
              ))}
            </section>
          )}
          <section className="card pending-card">
            <div className="card-title">
              <Send size={22} />
              <h2>Pending Action</h2>
            </div>
            {pending ? (
              <button
                className="pending-action"
                onClick={() => setReview(true)}
              >
                <span>
                  <strong>
                    {pending.action} · {pending.amount} {pending.token}
                  </strong>
                  <small>To {pending.recipient} · review required</small>
                </span>
                <ChevronRight size={20} />
              </button>
            ) : (
              <div className="pending-empty">
                <Check size={18} />
                You’re all caught up
              </div>
            )}
          </section>
          <section className="card authority-card">
            <div className="card-title">
              <ShieldCheck size={25} />
              <h2>Authority Summary</h2>
            </div>
            <div className="authority-row">
              <KeyRound size={20} />
              <span>Sign via wallet only</span>
              <span className="check-icon">
                <Check size={13} />
              </span>
            </div>
            <div className="authority-row">
              <Layers size={20} />
              <span>
                External sharing:{" "}
                {permissions.data?.find((p) => p.id === "external-rpc")
                  ?.value === "deny"
                  ? "denied"
                  : permissions.data?.find((p) => p.id === "external-rpc")
                        ?.value === "ask"
                    ? "ask first"
                    : "allowed"}
              </span>
              <span className="check-icon">
                <Check size={13} />
              </span>
            </div>
            <button
              className="authority-row"
              onClick={() => setPage("Permissions")}
            >
              <SlidersHorizontal size={20} />
              <span>Per-transaction limit</span>
              <span>≤ {restrictions.data?.maxTransaction ?? 1} ETH</span>
            </button>
            {security.data?.paused && (
              <div className="warning">
                Agent paused · no new signing requests
              </div>
            )}
          </section>
          <div className="wallet-footer">
            <ShieldCheck size={14} />
            <span>Your keys stay in your wallet</span>
            <button
              className="icon-button"
              title="Wallet settings"
              aria-label="Wallet settings"
              onClick={() => setPage("Settings")}
            >
              <ArrowUpRight size={15} />
            </button>
          </div>
        </>
      )}
      {review && pending && (
        <ReviewModal
          proposal={pending}
          onClose={() => setReview(false)}
          onComplete={() => {}}
        />
      )}
    </aside>
  );
}
