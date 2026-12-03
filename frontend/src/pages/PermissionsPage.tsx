import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { formatEther, parseEther } from "viem";
import { useResource } from "../hooks/useResource";
import { policyService, type AcrossWalletLimits, type AssetLimit, type CustomChain, type WalletPolicy } from "../services/policyService";
import { ErrorState, Loading, Modal, shortAddress } from "../components/common/UI";
import { ApiError } from "../services/apiClient";
import { RequireSession } from "../features/auth/RequireSession";
import { sessionStore } from "../features/auth/session";
import { AutopayPanel } from "../features/autopay/AutopayPanel";
import { TokenApprovals } from '../features/execution/TokenApprovals';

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
  return (
    <RequireSession page="Permissions" embedded>
      <Permissions />
      <section className="perm-group">
        <h2 className="section-label">Autopay</h2>
        <p className="perm-lead">Pay allowlisted recipients without a wallet prompt each time, from a vault contract your own wallet deploys and owns. The contract enforces your limits; this app only holds a gas-only key it lets make those payments.</p>
        <AutopayPanel />
      </section>
      <section className="perm-group">
        <h2 className="section-label">Token approvals</h2>
        <TokenApprovals />
      </section>
    </RequireSession>
  );
}

function Permissions() {
  const load = useCallback(async () => {
    const [policy, across] = await Promise.all([policyService.get(), policyService.acrossWallets()]);
    return { policy, across };
  }, []);
  const { data, setData, error, loading, reload } = useResource(load);
  const [saving, setSaving] = useState(false);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [unlockError, setUnlockError] = useState("");
  const [unlockBusy, setUnlockBusy] = useState(false);
  const pendingUnlock = useRef<{ resolve: () => void; reject: (error: Error) => void } | null>(null);

  useEffect(() => () => {
    pendingUnlock.current?.reject(new Error("Password verification was cancelled."));
    pendingUnlock.current = null;
  }, []);

  function askForPassword(): Promise<void> {
    setUnlockError("");
    setPassword("");
    setUnlockOpen(true);
    return new Promise((resolve, reject) => { pendingUnlock.current = { resolve, reject }; });
  }

  function cancelUnlock(): void {
    if (unlockBusy) return;
    setUnlockOpen(false);
    setPassword("");
    pendingUnlock.current?.reject(new Error("Password verification was cancelled."));
    pendingUnlock.current = null;
  }

  async function submitUnlock(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setUnlockBusy(true);
    setUnlockError("");
    try {
      await policyService.unlock(password);
      setUnlockOpen(false);
      setPassword("");
      pendingUnlock.current?.resolve();
      pendingUnlock.current = null;
    } catch (error) {
      setPassword("");
      setUnlockError(error instanceof ApiError && error.code === "CREDENTIALS_INVALID"
        ? "Incorrect account password."
        : error instanceof ApiError && error.code === "ACCOUNT_LOCKED"
          ? "Too many incorrect passwords. Try again later."
          : error instanceof Error ? error.message : "Could not verify your password.");
    } finally { setUnlockBusy(false); }
  }

  async function saveWithUnlock<T>(action: () => Promise<T>): Promise<T> {
    const token = sessionStore.load()?.token;
    try { return await action(); }
    catch (error) {
      if (!(error instanceof ApiError) || error.code !== "POLICY_PASSWORD_REQUIRED") throw error;
      await askForPassword();
      if (!token || sessionStore.load()?.token !== token) throw new Error("Your signed-in wallet changed. Review this permission and save it again.");
      return action();
    }
  }

  async function saveWallet(changes: Partial<Omit<WalletPolicy, "version">>): Promise<void> {
    setSaving(true);
    try {
      const policy = await saveWithUnlock(() => policyService.update(changes));
      setData((current) => ({ policy, across: current?.across ?? null }));
    } finally { setSaving(false); }
  }

  async function saveAcross(changes: Partial<Omit<AcrossWalletLimits, "version">>): Promise<void> {
    setSaving(true);
    try {
      const across = await saveWithUnlock(() => policyService.updateAcrossWallets(changes));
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
  const chainId = sessionStore.load()?.chainId;
  const native = (limits: readonly AssetLimit[] | undefined) => limits?.find((item) => item.chainId === chainId && item.asset === "native");
  const ethText = (limit: AssetLimit | undefined, others: number) =>
    limit ? `${formatEther(BigInt(limit.amount))} ETH` : others > 0 ? `${others} other limit${others === 1 ? "" : "s"}` : "No limit";
  const summary = (limits: readonly AssetLimit[] | undefined) => {
    const own = native(limits);
    return ethText(own, (limits?.length ?? 0) - (own ? 1 : 0));
  };
  const gas = (policy?.maximumGasCosts ?? []).map((entry) => ({ ...entry, asset: "native" }));
  const operations = policy?.supportedOperations ?? NO_OPERATIONS;
  const operationsText = operations.length === 0 ? "Transfers only"
    : operations.includes("contract_call") ? "Transfers and contract calls" : "Transfers only";
  const chainsText = allowedChains.length === 0 ? "Any network" : allowedChains.map((id) => chainName(id, customChains)).join(", ");

  async function applyPreset(preset: Preset): Promise<void> {
    if (chainId === undefined) throw new Error("Sign in with a wallet first.");
    const replace = (limits: readonly AssetLimit[], amount: string | null) => [
      ...limits.filter((item) => !(item.chainId === chainId && item.asset === "native")),
      ...(amount ? [{ chainId, asset: "native", amount: parseEther(amount).toString() }] : []),
    ];
    await saveWallet({
      maximumTransactionAmounts: replace(policy?.maximumTransactionAmounts ?? [], preset.perTransfer),
      dailySpendingLimits: replace(policy?.dailySpendingLimits ?? [], preset.perDay),
    });
  }

  return <div className="permissions-page">
    <div className="page-heading settings-section-heading"><div><h2>Permissions</h2><p>Limits the assistant must stay within. Anything left unset adds no limit.</p></div><button type="button" onClick={reload}>Refresh</button></div>

    <section className="perm-group">
      <h2 className="section-label">Safety level</h2>
      <Presets
        current={PRESETS.find((preset) => preset.perTransfer === amountOf(native(policy?.maximumTransactionAmounts)) && preset.perDay === amountOf(native(policy?.dailySpendingLimits)))?.key ?? "custom"}
        disabled={saving || chainId === undefined}
        onApply={applyPreset}
      />
    </section>

    <section className="perm-group">
      <h2 className="section-label">This wallet</h2>
      <div className="perm-rows">
        <PermissionRow title="Per-transfer limit" hint="Blocks any single transfer above this amount." value={summary(policy?.maximumTransactionAmounts)}>
          <LimitEditor label="Maximum per transaction" limits={policy?.maximumTransactionAmounts ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveWallet({ maximumTransactionAmounts: values })} />
        </PermissionRow>
        <PermissionRow title="Daily limit" hint="Total the assistant may send in one day." value={summary(policy?.dailySpendingLimits)}>
          <LimitEditor label="Daily spending limit" limits={policy?.dailySpendingLimits ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveWallet({ dailySpendingLimits: values })} />
        </PermissionRow>
        <PermissionRow title="Monthly limit" hint="Total the assistant may send in one month." value={summary(policy?.monthlySpendingLimits)}>
          <LimitEditor label="Monthly spending limit" limits={policy?.monthlySpendingLimits ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveWallet({ monthlySpendingLimits: values })} />
        </PermissionRow>
        <PermissionRow title="Per-request limit" hint="Total for everything in one request." value={summary(policy?.maximumPromptAmounts)}>
          <LimitEditor label="Maximum per prompt" limits={policy?.maximumPromptAmounts ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveWallet({ maximumPromptAmounts: values })} />
        </PermissionRow>
        <PermissionRow title="Gas cap" hint="Highest network fee allowed for one transaction." value={summary(gas)}>
          <LimitEditor label="Maximum gas cost" limits={gas} chains={allowedChains} chainLabel={chainLabel} nativeOnly disabled={saving} onSave={(values) => saveWallet({ maximumGasCosts: values.map(({ chainId: id, amount }) => ({ chainId: id, amount })) })} />
        </PermissionRow>
        <PermissionRow title="Allowed actions" hint="Contract calls must be turned on before the assistant can use them." value={operationsText}>
          <OperationsEditor values={operations} disabled={saving} onSave={(values) => saveWallet({ supportedOperations: values })} />
        </PermissionRow>
        <PermissionRow title="Networks" hint="Networks the assistant may use." value={chainsText}>
          <ChainsEditor values={allowedChains} customChains={customChains} disabled={saving} onSave={(chains, custom) => saveWallet({ allowedChains: chains, customChains: custom })} />
        </PermissionRow>
      </div>
    </section>

    <section className="perm-group">
      <h2 className="section-label">All your wallets</h2>
      <div className="perm-rows">
        <PermissionRow title="Daily limit" hint="Shared by every wallet on your account." value={summary(across?.dailyTransLimitAcrossWallets)}>
          <LimitEditor label="Daily spending limit" limits={across?.dailyTransLimitAcrossWallets ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveAcross({ dailyTransLimitAcrossWallets: values })} />
        </PermissionRow>
        <PermissionRow title="Monthly limit" hint="Shared by every wallet on your account." value={summary(across?.monthlyTransLimitAcrossWallets)}>
          <LimitEditor label="Monthly spending limit" limits={across?.monthlyTransLimitAcrossWallets ?? []} chains={allowedChains} chainLabel={chainLabel} disabled={saving} onSave={(values) => saveAcross({ monthlyTransLimitAcrossWallets: values })} />
        </PermissionRow>
      </div>
    </section>
    {unlockOpen && <Modal title="Confirm policy change" onClose={cancelUnlock}>
      <form onSubmit={(event) => { void submitUnlock(event); }}>
        <p>Enter your account password to change permissions. You can save more changes for five minutes after verification.</p>
        <label className="field">Account password
          <input type="password" autoComplete="current-password" autoFocus required value={password}
            onChange={(event) => setPassword(event.target.value)} disabled={unlockBusy} />
        </label>
        {unlockError && <p className="permission-feedback error" role="alert">{unlockError}</p>}
        <div className="modal-actions">
          <button type="button" onClick={cancelUnlock} disabled={unlockBusy}>Cancel</button>
          <button type="submit" className="primary" disabled={unlockBusy || !password}>Verify password</button>
        </div>
      </form>
    </Modal>}
  </div>;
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

interface Preset { readonly key: string; readonly name: string; readonly perTransfer: string | null; readonly perDay: string | null; readonly text: string }

/** Native ETH limits on the signed-in network. Other limits are left as they are. */
const PRESETS: readonly Preset[] = [
  { key: "cautious", name: "Cautious", perTransfer: "0.1", perDay: "1", text: "0.1 ETH per transfer · 1 ETH a day" },
  { key: "balanced", name: "Balanced", perTransfer: "0.5", perDay: null, text: "0.5 ETH per transfer · no daily limit" },
  { key: "open", name: "Open", perTransfer: null, perDay: null, text: "No ETH limits" },
];

function amountOf(limit: AssetLimit | undefined): string | null {
  return limit ? formatEther(BigInt(limit.amount)) : null;
}

function Presets({ current, disabled, onApply }: { current: string; disabled: boolean; onApply: (preset: Preset) => Promise<void> }) {
  const { feedback, clear, run } = useSettingFeedback();
  return <div className="perm-presets-wrap">
    <div className="perm-presets" role="radiogroup" aria-label="Safety level">
      {PRESETS.map((preset) => (
        <button key={preset.key} type="button" role="radio" aria-checked={current === preset.key}
          className={`perm-preset ${current === preset.key ? "active" : ""}`} disabled={disabled}
          onClick={() => { if (current === preset.key) return; clear(); void run(() => onApply(preset)); }}>
          <strong>{preset.name}</strong>
          <small>{preset.text}</small>
        </button>
      ))}
      <div className={`perm-preset custom ${current === "custom" ? "active" : ""}`} aria-hidden={current !== "custom"}>
        <strong>Custom</strong>
        <small>{current === "custom" ? "Your own limits, set below" : "Change any limit below"}</small>
      </div>
    </div>
    <SettingFeedback feedback={feedback} />
  </div>;
}

/** One setting: name, one-line hint and current value; opens its editor in place. */
function PermissionRow({ title, hint, value, children }: { title: string; hint: string; value: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <div className={`perm-row ${open ? "open" : ""}`}>
    <button type="button" className="perm-row-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <span className="perm-row-text"><strong>{title}</strong><small>{hint}</small></span>
      <span className="perm-row-value">{value}</span>
      <ChevronRight size={16} className="perm-row-chevron" />
    </button>
    {open && <div className="perm-row-editor">{children}</div>}
  </div>;
}
