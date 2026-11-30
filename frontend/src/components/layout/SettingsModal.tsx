import { useState } from "react";
import { BookUser, Check, ChevronRight, Layers, LogOut, Settings, Wallet } from "lucide-react";
import { Modal } from "../common/UI";
import { useApp } from "../../app/AppContext";
import { useTheme, type ThemePreference } from "../../app/theme";
import { useChatNav } from "../../features/chat/chatNav";

type Tab = "General" | "Wallet" | "Permissions";
const TABS: { name: Tab; icon: typeof Settings }[] = [
  { name: "General", icon: Settings },
  { name: "Wallet", icon: Wallet },
  { name: "Permissions", icon: Layers },
];

/** ChatGPT-style settings: tabs on the left, rows of label + control on the right. */
export function SettingsModal({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<Tab>("General");
  return (
    <Modal title="Settings" onClose={onClose}>
      <div className="settings-layout">
        <div className="settings-tabs" role="tablist" aria-label="Settings sections">
          {TABS.map(({ name, icon: Icon }) => (
            <button
              key={name}
              role="tab"
              aria-selected={tab === name}
              className={tab === name ? "active" : ""}
              onClick={() => setTab(name)}
            >
              <Icon size={16} />
              {name}
            </button>
          ))}
        </div>
        <div className="settings-panel" role="tabpanel">
          {tab === "General" ? <GeneralTab /> : tab === "Wallet" ? <WalletTab onClose={onClose} /> : <PermissionsTab onClose={onClose} />}
        </div>
      </div>
    </Modal>
  );
}

function GeneralTab() {
  const { preference, setPreference } = useTheme();
  const nav = useChatNav();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  return (
    <>
      <div className="settings-row">
        <div>
          <strong>Appearance</strong>
        </div>
        <select
          aria-label="Appearance"
          value={preference}
          onChange={(event) => setPreference(event.target.value as ThemePreference)}
        >
          <option value="system">System</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </div>
      <div className="settings-row">
        <div>
          <strong>Advanced mode</strong>
          <small>Show execution traces in chat. Values stay redacted.</small>
        </div>
        <Switch
          label="Advanced mode"
          checked={nav.advancedMode}
          disabled={!nav.supportsAdvancedMode || saving}
          onChange={async (enabled) => {
            setSaving(true);
            setError("");
            try {
              await nav.setAdvancedMode(enabled);
            } catch (caught) {
              setError((caught as Error).message);
            } finally {
              setSaving(false);
            }
          }}
        />
      </div>
      {!nav.supportsAdvancedMode && <p className="muted settings-note">Sign in to change advanced mode.</p>}
      {error && <p className="notice warn" role="alert">{error}</p>}
    </>
  );
}

function WalletTab({ onClose }: { onClose: () => void }) {
  const { wallet } = useChatNav();
  if (!wallet) return <p className="muted">No wallet is signed in. Connect one from the chat screen.</p>;
  return (
    <>
      <div className="settings-row">
        <div>
          <strong>Wallet</strong>
          <small className="mono">{wallet.address}</small>
        </div>
      </div>
      <div className="settings-row">
        <div>
          <strong>Network</strong>
          <small>{wallet.chainName ?? "Unknown network"}</small>
        </div>
      </div>
      <div className="settings-subheading">Wallet provider</div>
      {wallet.providers.map((provider) => (
        <button
          key={provider.uid}
          className="settings-row settings-row-button"
          disabled={provider.active}
          onClick={() => wallet.switchProvider(provider.uid)}
        >
          <div>
            <strong>{provider.name}</strong>
            <small>{provider.status}</small>
          </div>
          {provider.active && <Check size={16} aria-label="Active" />}
        </button>
      ))}
      <button
        className="settings-row settings-row-button danger"
        onClick={() => {
          wallet.signOut();
          onClose();
        }}
      >
        <div>
          <strong>Sign out this wallet</strong>
        </div>
        <LogOut size={16} />
      </button>
    </>
  );
}

function PermissionsTab({ onClose }: { onClose: () => void }) {
  const { setPage } = useApp();
  const open = (page: "Permissions" | "Phonebook") => {
    setPage(page);
    onClose();
  };
  return (
    <>
      <button className="settings-row settings-row-button" onClick={() => open("Permissions")}>
        <div>
          <strong>Transfer policies and Autopay</strong>
          <small>Per-transfer and daily limits, gas cap, Autopay budget</small>
        </div>
        <ChevronRight size={16} />
      </button>
      <button className="settings-row settings-row-button" onClick={() => open("Phonebook")}>
        <div>
          <strong>Phonebook</strong>
          <small>Saved and blocked recipients</small>
        </div>
        <BookUser size={16} />
      </button>
    </>
  );
}

export function Switch({ checked, onChange, label, disabled }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`switch ${checked ? "on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}
