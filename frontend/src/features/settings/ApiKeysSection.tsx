import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { KeyRound } from "lucide-react";
import { Modal } from "../../components/common/UI";
import { ApiError } from "../../services/apiClient";
import { apiKeysService, type ApiKeyKind, type ApiKeyStatus, type ApiKeysOverview, type ModelApi, type ModelProviderInfo } from "../../services/apiKeysService";
import { policyService } from "../../services/policyService";
import { RpcSection } from './RpcSection';

const ROWS: { kind: ApiKeyKind; title: string; uses: string; placeholder: string }[] = [
  { kind: "model", title: "Model key", uses: "Runs the assistant (planner, builder, reviewer) and contract checks on your own model account.", placeholder: "sk-…" },
  { kind: "etherscan", title: "Etherscan key", uses: "Contract ABIs and verified source code.", placeholder: "Etherscan API key" },
  { kind: "coingecko", title: "CoinGecko key", uses: "Live prices and fiat conversions (demo keys start with CG-).", placeholder: "CG-…" },
  { kind: "pinecone", title: "Pinecone key", uses: "Retrieval index for custom smart contracts (built once in your own Pinecone account).", placeholder: "pcsk_…" },
];
const apiLabel = (api: ModelApi) => api === "responses" ? "Responses" : "Chat Completions";
const inferProviderId = (baseUrl: string | undefined, providers: readonly ModelProviderInfo[]) =>
  !baseUrl ? "openai" : (providers.find((p) => p.defaultBaseUrl === baseUrl)?.id ?? "custom");

/** What is limited while a key is missing (this app ships no keys of its own). */
const MISSING: Record<ApiKeyKind, string> = {
  model: "",
  etherscan: "Not set: contract ABIs and verified source can't be fetched.",
  coingecko: "Not set: prices use the public rate-limited API.",
  pinecone: "Not set: custom contracts are generated without retrieval context.",
};

const ERRORS: Record<string, string> = {
  KEY_REJECTED: "The provider rejected this key.",
  PROVIDER_UNREACHABLE: "Could not reach the provider to check the key. Try again.",
  INVALID_KEY: "That does not look like a valid key.",
  CREDENTIALS_INVALID: "Incorrect account password.",
  ACCOUNT_LOCKED: "Too many incorrect passwords. Try again later.",
  KEK_UNAVAILABLE: "The server cannot reach its credential store right now.",
};

/** Progress of the retrieval index after a Pinecone key is saved (built in the background, minutes). */
function PineconeIndex() {
  const [state, setState] = useState<Awaited<ReturnType<typeof apiKeysService.pineconeIndex>>>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const next = await apiKeysService.pineconeIndex();
        if (!alive) return;
        setState(next);
        if (next.index === "building" || next.corpus === "missing") timer = setTimeout(() => void tick(), 5000);
      } catch { /* leave the last state */ }
    };
    void tick();
    return () => { alive = false; clearTimeout(timer); };
  }, [busy]);
  if (!state) return null;
  const text = !state.available ? "Contract service not running."
    : state.corpus === "missing" ? "Preparing the contract corpus…"
      : state.index === "building" ? "Building the index in your Pinecone account…"
        : state.index === "ready" && state.owner_matches ? "Index ready."
          : state.index === "failed" ? "Index build failed."
            : "Index not built for this key.";
  const canBuild = state.available && state.corpus === "ready" && state.index !== "building" && !(state.index === "ready" && state.owner_matches);
  return (
    <small className="api-key-state">
      {text}{" "}
      {canBuild && (
        <button type="button" className="text-button" disabled={busy}
          onClick={async () => { setBusy(true); try { await apiKeysService.rebuildPineconeIndex(); } finally { setBusy(false); } }}>
          Build index
        </button>
      )}
    </small>
  );
}

const message = (error: unknown) =>
  error instanceof ApiError ? (error.code && ERRORS[error.code]) || error.message : error instanceof Error ? error.message : "Something went wrong.";

/** Settings → Developer → API keys. Keys go to the server once, are checked, stored encrypted, and never shown again. */
export function ApiKeysSection() {
  const [overview, setOverview] = useState<ApiKeysOverview | null>(null);
  const [loadError, setLoadError] = useState("");
  const [editing, setEditing] = useState<ApiKeyKind | null>(null);
  const [unlock, setUnlock] = useState<{ resolve: () => void; reject: (e: Error) => void } | null>(null);
  const unlockRef = useRef(unlock);
  unlockRef.current = unlock;

  const reload = useCallback(async () => {
    try { setOverview(await apiKeysService.get()); setLoadError(""); }
    catch (error) { setLoadError(message(error)); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => () => unlockRef.current?.reject(new Error("Password verification was cancelled.")), []);

  /** Runs a write; on POLICY_PASSWORD_REQUIRED asks for the account password once and retries. */
  async function withUnlock<T>(action: () => Promise<T>): Promise<T> {
    try { return await action(); }
    catch (error) {
      if (!(error instanceof ApiError) || error.code !== "POLICY_PASSWORD_REQUIRED") throw error;
      await new Promise<void>((resolve, reject) => setUnlock({ resolve, reject }));
      return action();
    }
  }

  const statusOf = (kind: ApiKeyKind) => overview?.keys.find((k) => k.kind === kind);
  const free = overview?.freeTier;
  const freeText = free?.dailyTokens == null
    ? "Using the server's shared key."
    : free.dailyTokens === 0
      ? "No shared key: add your own to chat."
      : `Using the server's shared key: ${Math.min(100, Math.round((free.usedToday / free.dailyTokens) * 100))}% of today's free allowance used.`;

  return (
    <>
      <div className="settings-subheading">API keys</div>
      {loadError && <p className="notice warn" role="alert">{loadError}</p>}
      {ROWS.map((row) => {
        const status = statusOf(row.kind);
        return (
          <div className="settings-row api-key-row" key={row.kind}>
            <div>
              <strong><KeyRound size={14} /> {row.title}</strong>
              <small>{row.uses}</small>
              <small className="api-key-state">
                {status?.configured
                  ? <>Your key ••••{status.hint}{status.api ? ` · ${apiLabel(status.api)}` : ""}{status.model ? ` · ${status.model}` : ""}{status.baseUrl ? ` · ${status.baseUrl}` : ""}</>
                  : row.kind === "model" ? freeText : MISSING[row.kind]}
              </small>
              {row.kind === "pinecone" && status?.configured && <PineconeIndex />}
            </div>
            <div className="api-key-actions">
              <button type="button" onClick={() => setEditing(row.kind)} disabled={!overview}>{status?.configured ? "Replace" : "Add"}</button>
              {status?.configured && (
                <RemoveButton onRemove={async () => { await withUnlock(() => apiKeysService.remove(row.kind)); await reload(); }} />
              )}
            </div>
          </div>
        );
      })}
      <p className="muted settings-note">Keys are checked with the provider, stored encrypted on this server, and never shown again or sent to the AI model.</p>

      {editing && (
        <KeyDialog
          row={ROWS.find((r) => r.kind === editing)!}
          current={statusOf(editing)}
          providers={overview?.providers ?? []}
          onClose={() => setEditing(null)}
          onSave={async (body) => { await withUnlock(() => apiKeysService.set(editing, body)); setEditing(null); await reload(); }}
        />
      )}
      <RpcSection withUnlock={withUnlock} />
      {unlock && (
        <PasswordDialog
          onDone={() => { unlock.resolve(); setUnlock(null); }}
          onCancel={() => { unlock.reject(new Error("Password verification was cancelled.")); setUnlock(null); }}
        />
      )}
    </>
  );
}

function RemoveButton({ onRemove }: { onRemove: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <>
      <button type="button" disabled={busy} onClick={() => {
        setBusy(true); setError("");
        onRemove().catch((e) => setError(message(e))).finally(() => setBusy(false));
      }}>Remove</button>
      {error && <small className="permission-feedback error" role="alert">{error}</small>}
    </>
  );
}

function KeyDialog({ row, current, providers, onClose, onSave }: {
  row: (typeof ROWS)[number];
  current: ApiKeyStatus | undefined;
  providers: readonly ModelProviderInfo[];
  onClose: () => void;
  onSave: (body: { key: string; baseUrl?: string; model?: string; provider?: string }) => Promise<void>;
}) {
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(current?.baseUrl ?? "");
  const [model, setModel] = useState(current?.model ?? "");
  const [providerId, setProviderId] = useState<string>(() => inferProviderId(current?.baseUrl, providers));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      await onSave({ key, ...(row.kind === "model" ? { provider: providerId } : {}), ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}), ...(model.trim() ? { model: model.trim() } : {}) });
    } catch (e) {
      setError(message(e));
    } finally {
      setKey(""); // never keep the key in state after a submit
      setBusy(false);
    }
  }

  return (
    <Modal title={`${current?.configured ? "Replace" : "Add"} ${row.title.toLowerCase()}`} onClose={() => { if (!busy) onClose(); }}>
      <form onSubmit={(event) => { void submit(event); }}>
        <label className="field">API key
          <input type="password" autoComplete="off" spellCheck={false} autoFocus required value={key}
            placeholder={row.placeholder} onChange={(event) => setKey(event.target.value)} disabled={busy} />
        </label>
        {row.kind === "model" && (
          <>
            <label className="field">Platform
              <select value={providerId} onChange={(event) => {
                const next = providers.find((p) => p.id === event.target.value);
                setProviderId(event.target.value);
                setBaseUrl(next?.defaultBaseUrl ?? "");
              }} disabled={busy}>
                {providers.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
            {providerId !== "openai" && <label className="field">Base URL <small className="muted">(OpenAI-compatible endpoint, including /v1)</small>
              <input type="url" required value={baseUrl} placeholder="https://provider.example/v1" onChange={(event) => setBaseUrl(event.target.value)} disabled={busy} />
            </label>}
            <label className="field">Model <small className="muted">{providerId === "openai" ? "(optional)" : "(required)"}</small>
              <input required={providerId !== "openai"} value={model} placeholder="gpt-5-mini" onChange={(event) => setModel(event.target.value)} disabled={busy} />
            </label>
          </>
        )}
        {error && <p className="permission-feedback error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy || !key}>{busy ? "Checking…" : "Check and save"}</button>
        </div>
      </form>
    </Modal>
  );
}

function PasswordDialog({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError("");
    try { await policyService.unlock(password); onDone(); }
    catch (e) { setError(message(e)); }
    finally { setPassword(""); setBusy(false); }
  }
  return (
    <Modal title="Confirm with your password" onClose={() => { if (!busy) onCancel(); }}>
      <form onSubmit={(event) => { void submit(event); }}>
        <p>Enter your account password to change API keys. You can make more changes for five minutes after verification.</p>
        <label className="field">Account password
          <input type="password" autoComplete="current-password" autoFocus required value={password}
            onChange={(event) => setPassword(event.target.value)} disabled={busy} />
        </label>
        {error && <p className="permission-feedback error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy || !password}>Verify password</button>
        </div>
      </form>
    </Modal>
  );
}
