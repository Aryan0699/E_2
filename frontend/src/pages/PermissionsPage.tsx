import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { erc20Abi, formatEther, formatUnits, parseEther } from "viem";
import { useConnection, usePublicClient, useWriteContract } from "wagmi";
import { sessionStore } from "../features/auth/session";
import { transactionsService, type TokenApproval } from "../services/transactionsService";
import { useResource } from "../hooks/useResource";
import { policyService, type AcrossWalletLimits, type AssetLimit, type CustomChain, type WalletPolicy } from "../services/policyService";
import { Badge, CopyButton, ErrorState, Loading, Modal, shortAddress } from "../components/common/UI";
import { RequireSession } from "../features/auth/RequireSession";

const NO_OPERATIONS: readonly string[] = [];
const NO_CHAINS: readonly number[] = [];
const NO_CUSTOM_CHAINS: readonly CustomChain[] = [];
const BUILTIN_CHAINS = [
  { name: "Ethereum Mainnet", chainId: 1 },
  { name: "Sepolia", chainId: 11155111 },
] as const;

type Feedback = { readonly kind: "success" | "error"; readonly message: string } | null;

function useSettingFeedback() {
  const [feedback, setFeedback] = useState<Feedback>(null);
  const clear = () => setFeedback(null);
  const run = async (action: () => Promise<void>): Promise<boolean> => {
    clear();
    try {
      await action();
      setFeedback({ kind: "success", message: "Saved." });
      return true;
    } catch (error) {
      setFeedback({ kind: "error", message: error instanceof Error ? error.message : "Could not save this permission." });
      return false;
    }
  };
  return { feedback, clear, run };
}

function SettingFeedback({ feedback }: { feedback: Feedback }) {
  return feedback && <p className={`permission-feedback ${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"}>{feedback.message}</p>;
}

function chainName(chainId: number, customChains: readonly CustomChain[]): string {
  return BUILTIN_CHAINS.find((chain) => chain.chainId === chainId)?.name ??
    customChains.find((chain) => chain.chainId === chainId)?.name ?? `Chain ${chainId}`;
}

export function PermissionsPage() {
  return <RequireSession page="Permissions"><Permissions /></RequireSession>;
}

function Permissions() {
  const load = useCallback(async () => {
    const [policy, across] = await Promise.all([policyService.get(), policyService.acrossWallets()]);
    return { policy, across };
  }, []);
  const { data, setData, error, loading, reload } = useResource(load);
  const [saving, setSaving] = useState(false);

  async function saveWallet(changes: Partial<Omit<WalletPolicy, "version">>): Promise<void> {
    setSaving(true);
    try {
      const policy = await policyService.update(changes);
      setData((current) => ({ policy, across: current?.across ?? null }));
    } finally { setSaving(false); }
  }

  async function saveAcross(changes: Partial<Omit<AcrossWalletLimits, "version">>): Promise<void> {
    setSaving(true);
    try {
      const across = await policyService.updateAcrossWallets(changes);
      setData((current) => ({ policy: current?.policy ?? null, across }));
    } finally { setSaving(false); }
  }

  if (loading) return <Loading />;
  if (error) return <ErrorState error={error} retry={reload} />;
  const policy = data?.policy;
  const across = data?.across;
  const allowedChains = policy?.allowedChains ?? NO_CHAINS;
  const customChains = policy?.customChains ?? NO_CUSTOM_CHAINS;
  const chainLabel = (id: number) => `${chainName(id, customChains)} · ${id}`;
  return <div className="permissions-page">
    <div className="page-heading"><div><h1>Permissions</h1><p>Choose limits for this wallet. Any permission you leave unset adds no restriction.</p></div><button type="button" onClick={reload}>Refresh</button></div>
    <section className="card permission-card">
      <div className="permission-card-heading"><h2>This wallet</h2><p>Changes are saved to the wallet currently signed in.</p></div>
      <OperationsEditor values={policy?.supportedOperations ?? NO_OPERATIONS} disabled={saving} onSave={(values) => saveWallet({ supportedOperations: values })} />
      <ChainsEditor values={allowedChains} customChains={customChains} disabled={saving} onSave={(chains, custom) => saveWallet({ allowedChains: chains, customChains: custom })} />
      <LimitEditor label="Maximum per transaction" limits={policy?.maximumTransactionAmounts ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveWallet({ maximumTransactionAmounts: values })} />
      <LimitEditor label="Maximum per prompt" limits={policy?.maximumPromptAmounts ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveWallet({ maximumPromptAmounts: values })} />
      <LimitEditor label="Daily spending limit" limits={policy?.dailySpendingLimits ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveWallet({ dailySpendingLimits: values })} />
      <LimitEditor label="Monthly spending limit" limits={policy?.monthlySpendingLimits ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveWallet({ monthlySpendingLimits: values })} />
      <LimitEditor label="Maximum gas cost" limits={(policy?.maximumGasCosts ?? []).map((entry) => ({ ...entry, asset: "native" }))} chains={allowedChains} chainLabel={chainLabel} nativeOnly disabled={saving} onSave={(values) => saveWallet({ maximumGasCosts: values.map(({ chainId, amount }) => ({ chainId, amount })) })} />
    </section>
    <TokenApprovals />
    <section className="card permission-card">
      <div className="permission-card-heading"><h2>All your wallets</h2><p>These spending limits apply across wallets linked to your account.</p></div>
      <LimitEditor label="Daily spending limit" limits={across?.dailyTransLimitAcrossWallets ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveAcross({ dailyTransLimitAcrossWallets: values })} />
      <LimitEditor label="Monthly spending limit" limits={across?.monthlyTransLimitAcrossWallets ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveAcross({ monthlyTransLimitAcrossWallets: values })} />
    </section>
  </div>;
}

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

function TokenApprovals() {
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
        <p>Approvals from confirmed transactions made through this app, on your signed-in chain. Allowances are checked on-chain; approvals made elsewhere may be missing.</p>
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

function OperationsEditor({ values, disabled, onSave }: { values: readonly string[]; disabled: boolean; onSave: (values: string[]) => Promise<void> }) {
  const [selected, setSelected] = useState<string[]>([...values]);
  const { feedback, clear, run } = useSettingFeedback();
  useEffect(() => setSelected([...values]), [values]);
  return <div className="permission-setting">
    <div className="permission-setting-title"><h3>Allowed operations</h3><small>Leave all unchecked to allow transfers. Contract calls require explicit enablement; internal token spending, approvals and recipients are not fully checked.</small></div>
    <div className="permission-controls">
      {(["native_transfer", "erc20_transfer", "contract_call"] as const).map((operation) => <label className="permission-choice" key={operation}>
        <input type="checkbox" checked={selected.includes(operation)} onChange={(event) => { clear(); setSelected((current) => event.target.checked ? [...current, operation] : current.filter((item) => item !== operation)); }} />
        {operation === "native_transfer" ? "ETH transfer" : operation === "erc20_transfer" ? "Token transfer" : "Arbitrary contract call"}
      </label>)}
      <button type="button" className="primary" disabled={disabled} onClick={() => { void run(() => onSave(selected)); }}>Save operations</button>
    </div>
    <SettingFeedback feedback={feedback} />
  </div>;
}

function ChainsEditor({ values, customChains, disabled, onSave }: {
  values: readonly number[]; customChains: readonly CustomChain[]; disabled: boolean;
  onSave: (chains: number[], custom: CustomChain[]) => Promise<void>;
}) {
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");
  const [chainId, setChainId] = useState("");
  const [inputError, setInputError] = useState("");
  const { feedback, clear, run } = useSettingFeedback();
  const options = [...BUILTIN_CHAINS, ...customChains.filter((chain) => !BUILTIN_CHAINS.some((preset) => preset.chainId === chain.chainId))];
  function add() {
    const other = selected === "other";
    const id = other ? Number(chainId.trim()) : Number(selected);
    const label = name.trim();
    if (!selected || !Number.isSafeInteger(id) || id <= 0 || (other && !/^[1-9][0-9]*$/.test(chainId.trim()))) {
      setInputError("Select a chain or enter a valid positive chain ID."); return;
    }
    if (values.includes(id)) { setInputError("This chain is already allowed."); return; }
    if (other && (!label || label.length > 80 || options.some((chain) => chain.name.toLowerCase() === label.toLowerCase()))) {
      setInputError("Enter a unique chain name (up to 80 characters)."); return;
    }
    setInputError("");
    void run(async () => {
      await onSave([...values, id], other ? [...customChains, { name: label, chainId: id }] : [...customChains]);
      setSelected(""); setName(""); setChainId("");
    });
  }
  return <div className="permission-setting">
    <div className="permission-setting-title"><h3>Allowed chains</h3><small>Saved chain IDs are used when checking transaction requests.</small></div>
    <div className="permission-controls">
      <SavedValues values={values.map((id) => ({ key: String(id), text: `${chainName(id, customChains)} · Chain ID ${id}` }))}
        disabled={disabled} onRemove={(key) => { void run(() => onSave(values.filter((id) => String(id) !== key), customChains.filter((chain) => String(chain.chainId) !== key))); }} />
      <div className="permission-form-row">
        <label className="field">Chain
          <select value={selected} onChange={(event) => { clear(); setInputError(""); setSelected(event.target.value); }}>
            <option value="">Select a chain</option>
            {options.map((chain) => <option value={chain.chainId} key={chain.chainId}>{chain.name} · {chain.chainId}</option>)}
            <option value="other">Other chain…</option>
          </select>
        </label>
        {selected === "other" && <>
          <label className="field">Chain name<input value={name} maxLength={80} placeholder="Network name" onChange={(event) => { clear(); setName(event.target.value); }} /></label>
          <label className="field">Chain ID<input value={chainId} inputMode="numeric" placeholder="Chain ID" onChange={(event) => { clear(); setChainId(event.target.value); }} /></label>
        </>}
        <button type="button" className="primary" disabled={disabled} onClick={add}>Add chain</button>
      </div>
    </div>
    {inputError && <p className="permission-feedback error" role="alert">{inputError}</p>}
    <SettingFeedback feedback={feedback} />
  </div>;
}

function SavedValues({ values, disabled, onRemove }: {
  values: readonly { key: string; text: string }[]; disabled: boolean; onRemove: (key: string) => void;
}) {
  return values.length === 0 ? <span className="permission-empty">Not set</span> : <div className="permission-saved-list">
    {values.map((value) => <div className="permission-saved-item" key={value.key}>
      <span>{value.text}</span><button type="button" disabled={disabled} onClick={() => onRemove(value.key)} aria-label={`Remove ${value.text}`}>Remove</button>
    </div>)}
  </div>;
}

function LimitEditor({ label, limits, chains, chainLabel, nativeOnly = false, disabled, onSave }: {
  label: string; limits: readonly AssetLimit[]; chains: readonly number[]; chainLabel: (id: number) => string;
  nativeOnly?: boolean; disabled: boolean; onSave: (values: AssetLimit[]) => Promise<void>;
}) {
  const [chain, setChain] = useState("");
  const [assetType, setAssetType] = useState<"native" | "token">("native");
  const [tokenAddress, setTokenAddress] = useState("");
  const [amount, setAmount] = useState("");
  const [inputError, setInputError] = useState("");
  const { feedback, clear, run } = useSettingFeedback();
  useEffect(() => { if (!chains.some((id) => String(id) === chain)) setChain(chains[0] === undefined ? "" : String(chains[0])); }, [chains, chain]);
  function save() {
    const chainId = Number(chain);
    const asset = assetType === "native" ? "native" : tokenAddress.trim();
    if (!chains.includes(chainId)) { setInputError("Choose one of your allowed chains."); return; }
    if (assetType === "token" && !/^0x[0-9a-fA-F]{40}$/.test(asset)) { setInputError("Enter a valid token address."); return; }
    let value: string;
    try {
      if (asset === "native") value = parseEther(amount.trim()).toString();
      else { if (!/^(0|[1-9][0-9]*)$/.test(amount.trim())) throw new Error(); value = amount.trim(); }
      if (BigInt(value) <= 0n) throw new Error();
    } catch { setInputError(asset === "native" ? "Enter a positive ETH amount with at most 18 decimal places." : "Enter a positive integer in token base units."); return; }
    setInputError("");
    const remaining = limits.filter((item) => !(item.chainId === chainId && item.asset.toLowerCase() === asset.toLowerCase()));
    void run(async () => { await onSave([...remaining, { chainId, asset, amount: value }]); setAmount(""); });
  }
  return <div className="permission-setting">
    <div className="permission-setting-title"><h3>{label}</h3><small>Native amounts are entered in ETH and saved in wei.</small></div>
    <div className="permission-controls">
      <SavedValues disabled={disabled} values={limits.map((limit) => ({
        key: `${limit.chainId}:${limit.asset}`,
        text: `${limit.asset === "native" ? `${formatEther(BigInt(limit.amount))} ETH` : `${limit.amount} base units · ${shortAddress(limit.asset)}`} · ${chainLabel(limit.chainId)}`,
      }))} onRemove={(key) => { void run(() => onSave(limits.filter((limit) => `${limit.chainId}:${limit.asset}` !== key))); }} />
      {chains.length === 0 ? <p className="permission-hint">Add an allowed chain above to set this limit.</p> : <div className="permission-form-row">
        <label className="field">Chain
          <select value={chain} onChange={(event) => { clear(); setChain(event.target.value); }}>
            {chains.map((id) => <option value={id} key={id}>{chainLabel(id)}</option>)}
          </select>
        </label>
        {!nativeOnly && <label className="field">Asset
          <select value={assetType} onChange={(event) => { clear(); setAssetType(event.target.value as "native" | "token"); }}>
            <option value="native">Native ETH</option><option value="token">ERC-20 token</option>
          </select>
        </label>}
        {assetType === "token" && !nativeOnly && <label className="field">Token address
          <input value={tokenAddress} placeholder="0x…" onChange={(event) => { clear(); setTokenAddress(event.target.value); }} />
        </label>}
        <label className="field">{assetType === "native" ? "Amount (ETH)" : "Token base units"}
          <input value={amount} inputMode="decimal" placeholder={assetType === "native" ? "0.01" : "1000000"} onChange={(event) => { clear(); setAmount(event.target.value); }} />
        </label>
        <button type="button" className="primary" disabled={disabled} onClick={save}>Save limit</button>
      </div>}
    </div>
    {inputError && <p className="permission-feedback error" role="alert">{inputError}</p>}
    <SettingFeedback feedback={feedback} />
  </div>;
}
