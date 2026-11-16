import { useEffect, useState } from "react";
import { Menu, Wallet, X } from "lucide-react";
import { useApp } from "./AppContext";
import { Sidebar } from "../components/layout/Sidebar";
import { WalletSidebar } from "../components/wallet/WalletSidebar";
import { ChatPage } from "../pages/ChatPage";
import { ActivityPage } from "../pages/ActivityPage";
import { PermissionsPage } from "../pages/PermissionsPage";
import { PhonebookPage } from "../pages/PhonebookPage";
import { PrivacyPage } from "../pages/PrivacyPage";
import { SettingsPage } from "../pages/SettingsPage";
import { AttackLabPage } from "../pages/AttackLabPage";
export default function App() {
  const { page, notice, setNotice, settings } = useApp();
  const [nav, setNav] = useState(false),
    [wallet, setWallet] = useState(false);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 5000);
    return () => clearTimeout(timer);
  }, [notice, setNotice]);
  return (
    <div
      className={`app-shell ${settings.data?.compact ? "compact-display" : ""}`}
    >
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Sidebar open={nav} onClose={() => setNav(false)} />
      <div className="mobile-topbar">
        <button
          className="icon-button"
          aria-label="Open navigation"
          onClick={() => setNav(true)}
        >
          <Menu size={22} />
        </button>
        <strong>Ethereum AI Wallet Agent</strong>
        <button
          className="icon-button"
          aria-label="Open wallet"
          onClick={() => setWallet(!wallet)}
        >
          {wallet ? <X size={21} /> : <Wallet size={21} />}
        </button>
      </div>
      <main
        id="main"
        className={page === "Chat" ? "main chat-main" : "main secondary-main"}
      >
        {page === "Chat" ? (
          <ChatPage />
        ) : (
          <div className="page-content" key={page}>
            {page === "Activity" ? (
              <ActivityPage />
            ) : page === "Permissions" ? (
              <PermissionsPage />
            ) : page === "Phonebook" ? (
              <PhonebookPage />
            ) : page === "Privacy" ? (
              <PrivacyPage />
            ) : page === "Settings" ? (
              <SettingsPage />
            ) : (
              <AttackLabPage />
            )}
          </div>
        )}
      </main>
      <WalletSidebar mobile={wallet} />
      {wallet && (
        <button
          className="wallet-scrim"
          aria-label="Close wallet"
          onClick={() => setWallet(false)}
        />
      )}{" "}
      {notice && (
        <div className="toast" role="status">
          <span>{notice}</span>
          <button
            className="icon-button"
            onClick={() => setNotice("")}
            aria-label="Dismiss notification"
          >
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
