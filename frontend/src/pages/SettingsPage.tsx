import { useEffect, useState } from "react";
import { CheckCircle2, Download, Pause, Play, ShieldCheck } from "lucide-react";
import { useApp } from "../app/AppContext";
import { useResource } from "../hooks/useResource";
import { settingsService } from "../services/settingsService";
import { walletService } from "../services/walletService";
import { securityService } from "../services/securityService";
import { privacyService } from "../services/privacyService";
import { activityService } from "../services/activityService";
import { chatService } from "../services/chatService";
import type { Settings } from "../types";
import {
  Badge,
  downloadJson,
  ErrorState,
  Field,
  Loading,
  Modal,
  Section,
  shortAddress,
} from "../components/common/UI";
import { apiMode } from "../services/apiClient";
import { simulateFailure } from "../mocks/adapter";
import { AutopayPanel } from "../features/autopay/AutopayPanel";
export function EmergencyPause() {
  const { security, notify } = useApp();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [confirm, setConfirm] = useState(false);
  const paused = security.data?.paused;
  return (
    <Section
      title="Emergency pause"
      description="Stop new agent actions and signing requests. Already signed or broadcast transactions cannot be reversed."
    >
      <div className="emergency-row">
        <Badge tone={paused ? "amber" : "green"}>
          {paused ? "Agent paused" : "Agent running"}
        </Badge>
        <button
          className={paused ? "primary" : "danger-button"}
          disabled={busy || !security.data}
          onClick={() => setConfirm(true)}
        >
          {paused ? <Play size={17} /> : <Pause size={17} />}{" "}
          {paused ? "Resume agent" : "Pause agent"}
        </button>
      </div>
      {security.error && (
        <ErrorState error={security.error} retry={security.reload} />
      )}{" "}
      {error && <ErrorState error={error} />}{" "}
      {confirm && (
        <Modal
          title={paused ? "Resume your agent?" : "Pause your agent?"}
          onClose={() => setConfirm(false)}
        >
          <p>
            {paused
              ? "New actions and wallet signature requests will be available again."
              : "The backend will stop new agent actions and signing requests. Pending blockchain transactions continue independently."}
          </p>
          {error && <ErrorState error={error} />}
          <div className="modal-actions">
            <button onClick={() => setConfirm(false)}>Cancel</button>
            <button
              className={paused ? "primary" : "danger-button"}
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  security.setData(await securityService.pause(!paused));
                  setConfirm(false);
                  notify(paused ? "Agent resumed" : "Agent paused");
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Updating…" : paused ? "Resume agent" : "Pause agent"}
            </button>
          </div>
        </Modal>
      )}
    </Section>
  );
}
export function SettingsPage() {
  const { wallet, security, notify, setPage, settings } = useApp();
  const { data, setData, error, loading, reload } = settings;
  const [saving, setSaving] = useState(""),
    [failure, setFailure] = useState(""),
    [success, setSuccess] = useState(""),
    [rpc, setRpc] = useState(""),
    [confirm, setConfirm] = useState<
      "delete-chats" | "clear-transactions" | "clear-local" | null
    >(null),
    [exportChat, setExportChat] = useState(false);
  useEffect(() => {
    if (data) setRpc(data.rpc);
  }, [data]);
  async function update<K extends keyof Settings>(key: K, value: Settings[K]) {
    setSaving(key);
    setFailure("");
    setSuccess("");
    try {
      const result = await settingsService.update({ [key]: value });
      setData(result);
      setSuccess("Saved");
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setSaving("");
    }
  }
  async function run(key: string, action: () => Promise<unknown>) {
    setSaving(key);
    setFailure("");
    try {
      await action();
      setSuccess("Done");
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setSaving("");
    }
  }
  if (loading) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;
  function select<K extends keyof Settings>(
    key: K,
    label: string,
    options: string[],
  ) {
    return (
      <div className="setting-row">
        <label htmlFor={`setting-${key}`}>{label}</label>
        <select
          id={`setting-${key}`}
          value={String(data![key])}
          disabled={!!saving}
          onChange={(e) => void update(key, e.target.value as Settings[K])}
        >
          {options.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
      </div>
    );
  }
  function toggle(
    key: "history" | "tracking" | "alerts" | "notifications" | "compact",
    label: string,
  ) {
    return (
      <div className="setting-row">
        <label htmlFor={`setting-${key}`}>{label}</label>
        <input
          id={`setting-${key}`}
          className="switch"
          role="switch"
          type="checkbox"
          checked={data![key]}
          disabled={!!saving}
          onChange={(e) => void update(key, e.target.checked)}
        />
      </div>
    );
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Settings</h1>
          <p>Make the agent work your way.</p>
        </div>
        <Badge tone="muted">
          {apiMode === "mock" ? "Mock API" : "HTTP API"}
        </Badge>
      </div>
      {failure && <ErrorState error={failure} />}
      <div className="save-status" role="status">
        {saving
          ? "Saving to backend…"
          : success && (
              <>
                <CheckCircle2 size={14} />
                {success}
              </>
            )}
      </div>
      <Section title="Wallet & network">
        <div className="setting-row">
          <span>
            Connected wallet
            <small>
              {wallet.data?.connected
                ? shortAddress(wallet.data.address)
                : "Not connected"}{" "}
              · EOA
            </small>
          </span>
          <button
            disabled={!!saving}
            onClick={() =>
              run("wallet", async () => {
                wallet.setData(
                  await (wallet.data?.connected
                    ? walletService.disconnect()
                    : walletService.connect()),
                );
              })
            }
          >
            {wallet.data?.connected ? "Disconnect" : "Connect"}
          </button>
        </div>
        <div className="setting-row">
          <label htmlFor="settings-network">Active network</label>
          <select
            id="settings-network"
            disabled={!!saving}
            value={wallet.data?.network || "Ethereum Mainnet"}
            onChange={(e) =>
              run("network", async () => {
                wallet.setData(await walletService.network(e.target.value));
              })
            }
          >
            <option>Ethereum Mainnet</option>
            <option>Sepolia</option>
          </select>
        </div>
        <form
          className="rpc-form"
          onSubmit={(e) => {
            e.preventDefault();
            void update("rpc", rpc);
          }}
        >
          <Field
            label="Custom RPC endpoint"
            hint="Use a public endpoint without embedded secrets."
          >
            <div className="input-action">
              <input
                type="url"
                placeholder="https://your-rpc-provider.example"
                value={rpc}
                onChange={(e) => setRpc(e.target.value)}
              />
              <button type="submit" disabled={!!saving}>
                Save
              </button>
            </div>
          </Field>
        </form>
      </Section>
      <Section title="AI & models">
        {select("model", "Selected model", [
          "Ethereum Agent · Local",
          "Backend configured model",
        ])}
        <div className="setting-row">
          <span>Model connection</span>
          <Badge tone="muted">
            {apiMode === "mock"
              ? "Demo adapter · no inference"
              : "Backend managed"}
          </Badge>
        </div>
        <div className="setting-row">
          <span>Inference backend / device</span>
          <span className="muted">{data.inference}</span>
        </div>
        {toggle("history", "Keep chat history")}
      </Section>
      <Section title="Privacy & data">
        <div className="setting-row">
          <label htmlFor="setting-ttl">Placeholder TTL (minutes)</label>
          <input
            id="setting-ttl"
            key={data.ttl}
            type="number"
            min={1}
            max={1440}
            defaultValue={data.ttl}
            disabled={!!saving}
            onBlur={(e) => {
              const value = Number(e.target.value);
              if (value > 0 && value <= 1440 && value !== data.ttl)
                void update("ttl", value);
            }}
          />
        </div>
        <div className="control-list">
          <button disabled={!!saving} onClick={() => setExportChat(true)}>
            Export a selected chat
            <Download size={16} />
          </button>
          <button
            disabled={!!saving}
            onClick={() =>
              run("export-tx", async () =>
                downloadJson(
                  "cached-transactions.json",
                  (await activityService.list()).filter(
                    (a) => a.category === "transaction",
                  ),
                ),
              )
            }
          >
            Export cached transactions
            <Download size={16} />
          </button>
          <button
            disabled={!!saving}
            onClick={() =>
              run("expired", async () => {
                await privacyService.clear("clear-expired");
                notify("Expired mappings cleared");
              })
            }
          >
            Clear expired mappings
          </button>
          <button onClick={() => setConfirm("clear-local")}>
            Clear local mappings
          </button>
          <button onClick={() => setConfirm("delete-chats")}>
            Delete chat history
          </button>
          <button onClick={() => setConfirm("clear-transactions")}>
            Clear cached transaction history
          </button>
        </div>
      </Section>
      <Section title="Security">
        <div className="setting-row">
          <span>Vault status</span>
          <Badge tone="green">
            <ShieldCheck size={13} />
            {security.data?.vault || "Unavailable"}
          </Badge>
        </div>
        <div className="setting-row">
          <span>OS keyring</span>
          <span className="muted">
            {security.data?.keyring || "Unavailable"}
          </span>
        </div>
        <div className="setting-row">
          <span>Input guardrails</span>
          <Badge tone="green">Mandatory protection</Badge>
        </div>
        <button className="text-button" onClick={() => setPage("Activity")}>
          View security-event history
        </button>
      </Section>
      <EmergencyPause />
      <Section
        title="Autopay"
        description="Send the assistant's checked transactions from a small autopay wallet, without a wallet prompt each time, within the limits you set."
      >
        <AutopayPanel />
      </Section>
      <Section title="Transaction preferences">
        {select("gas", "Gas preference", [
          "Economy",
          "Standard",
          "Fast",
          "Custom",
        ])}
        {data.gas === "Custom" && (
          <div className="setting-row">
            <label htmlFor="custom-gas">Custom gas (Gwei)</label>
            <input
              id="custom-gas"
              type="number"
              min={0.1}
              step={0.1}
              key={data.customGasGwei}
              defaultValue={data.customGasGwei}
              disabled={!!saving}
              onBlur={(e) => {
                const n = Number(e.target.value);
                if (n > 0 && n !== data.customGasGwei)
                  void update("customGasGwei", n);
              }}
            />
          </div>
        )}
        {select("slippage", "Default slippage", [
          "0.1%",
          "0.5%",
          "1%",
          "Custom",
        ])}
        {data.slippage === "Custom" && (
          <div className="setting-row">
            <label htmlFor="custom-slippage">Custom slippage (%)</label>
            <input
              id="custom-slippage"
              type="number"
              min={0}
              max={100}
              step={0.1}
              key={data.customSlippage}
              defaultValue={data.customSlippage}
              disabled={!!saving}
              onBlur={(e) => {
                const n = Number(e.target.value);
                if (n >= 0 && n <= 100 && n !== data.customSlippage)
                  void update("customSlippage", n);
              }}
            />
          </div>
        )}
        {toggle("tracking", "Track pending transactions")}
        {select("display", "Confirmation display", ["Compact", "Detailed"])}
        {toggle("alerts", "Spending alerts")}
        <div className="setting-row">
          <label htmlFor="setting-deadline">
            Transaction deadline (minutes)
          </label>
          <input
            id="setting-deadline"
            type="number"
            min={1}
            max={120}
            key={data.deadline}
            defaultValue={data.deadline}
            disabled={!!saving}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (n >= 1 && n <= 120 && n !== data.deadline)
                void update("deadline", n);
            }}
          />
        </div>
      </Section>
      <Section title="Appearance">
        {select("appearance", "Theme preference", ["Light", "Dark", "System"])}
        <p className="page-footnote">
          Theme preference is saved for backend integration. This demo preserves
          the supplied light gradient.
        </p>
        {toggle("notifications", "Notifications")}
        {toggle("compact", "Compact display")}
        {apiMode === "mock" && (
          <button
            className="text-button"
            onClick={() => {
              simulateFailure();
              notify(
                "The next API request will fail, so you can test retry behavior.",
              );
            }}
          >
            Demo: simulate next request failure
          </button>
        )}
      </Section>
      {exportChat && <ChatExport onClose={() => setExportChat(false)} />}{" "}
      {confirm && (
        <Modal title="Clear stored data?" onClose={() => setConfirm(null)}>
          <p>
            {confirm === "delete-chats"
              ? "All conversations will be deleted."
              : confirm === "clear-local"
                ? "All local placeholder mappings will be cleared. Public blockchain data is unaffected."
                : "Locally cached transactions will be cleared. Public blockchain data is unaffected."}
          </p>
          {failure && <ErrorState error={failure} />}
          <div className="modal-actions">
            <button onClick={() => setConfirm(null)}>Keep data</button>
            <button
              className="danger-button"
              disabled={!!saving}
              onClick={() =>
                run("clear", async () => {
                  if (confirm === "clear-local")
                    await privacyService.clear("clear-local");
                  else await settingsService.action(confirm);
                  setConfirm(null);
                  notify("Data cleared");
                })
              }
            >
              {saving ? "Clearing…" : "Confirm deletion"}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
function ChatExport({ onClose }: { onClose: () => void }) {
  const { data, loading, error, reload } = useResource(chatService.list);
  return (
    <Modal title="Export a conversation" onClose={onClose}>
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState error={error} retry={reload} />
      ) : (
        <>
          <p>
            Exports contain conversation text and public transaction details.
            Review the file before sharing.
          </p>
          <div className="history-list">
            {data?.map((c) => (
              <button
                key={c.id}
                onClick={() => downloadJson("wallet-chat.json", c)}
              >
                {c.title}
                <Download size={16} />
              </button>
            ))}
          </div>
          {!data?.length && <p>No conversations to export.</p>}
        </>
      )}
    </Modal>
  );
}
