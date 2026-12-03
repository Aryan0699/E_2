import { useState } from "react";
import { Code2, Layers, Settings, Zap } from "lucide-react";
import { ApiKeysSection } from "../features/settings/ApiKeysSection";
import { useApp } from "../app/AppContext";
import { useTheme, type ThemePreference } from "../app/theme";
import { useChatNav } from "../features/chat/chatNav";
import type { SettingsTab } from "../types";
import { AutopayPage, PermissionsPage } from "./PermissionsPage";

const TABS: { key: SettingsTab; name: string; icon: typeof Settings }[] = [
  { key: "general", name: "General", icon: Settings },
  { key: "developer", name: "Developer", icon: Code2 },
  { key: "permissions", name: "Permissions", icon: Layers },
  { key: "autopay", name: "Autopay", icon: Zap },
];

/** Settings as a full page: horizontal tabs on top, the chosen section centered below. */
export function SettingsPage() {
  const { route, setPage } = useApp();
  const tab: SettingsTab = route.view === "page" && route.page === "Settings" ? route.tab : "general";
  return (
    <div className="settings-page">
      <div className="page-heading">
        <div>
          <h1>Settings</h1>
          <p>Appearance, developer options, the limits the assistant must stay within, and Autopay.</p>
        </div>
      </div>
      <div className="settings-layout">
        <div className="settings-tabs" role="tablist" aria-label="Settings sections">
          {TABS.map(({ key, name, icon: Icon }) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              className={tab === key ? "active" : ""}
              onClick={() => setPage("Settings", key)}
            >
              <Icon size={16} />
              {name}
            </button>
          ))}
        </div>
        <div className="settings-panel" role="tabpanel">
          {tab === "general" ? <GeneralTab /> : tab === "developer" ? <DeveloperTab /> : tab === "autopay" ? <AutopayPage /> : <PermissionsPage />}
        </div>
      </div>
    </div>
  );
}

function GeneralTab() {
  const { preference, setPreference } = useTheme();
  return (
    <div className="settings-row">
      <div>
        <strong>Appearance</strong>
      </div>
      <select aria-label="Appearance" value={preference} onChange={(event) => setPreference(event.target.value as ThemePreference)}>
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </div>
  );
}

/** Developer options: advanced mode and your own provider API keys. */
function DeveloperTab() {
  const nav = useChatNav();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  return (
    <>
      <div className="settings-row">
        <div>
          <strong>Advanced mode</strong>
          <small>Show execution steps in chat, with your real names and addresses. Keys and passwords stay hidden.</small>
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
      {nav.supportsAdvancedMode && <ApiKeysSection />}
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
