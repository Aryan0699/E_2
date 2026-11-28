import { useEffect, useState } from "react";
import { Menu, X } from "lucide-react";
import { useApp } from "./AppContext";
import { closeTicketToChat } from "./router";
import { Sidebar } from "../components/layout/Sidebar";
import { LiveChat } from "../features/chat/LiveChat";
import { ActivityPage } from "../pages/ActivityPage";
import { PermissionsPage } from "../pages/PermissionsPage";
import { PhonebookPage } from "../pages/PhonebookPage";
import { ExecutionView, useExecutionSession } from "../features/execution/ExecutionView";
import { wagmiConfig } from "../features/wallet/wagmi";

export default function App() {
  return wagmiConfig ? <ConnectedApp /> : <AppShell />;
}
// no re auth require to call the execution {no websocket drop}
function ConnectedApp() {
  const execution = useExecutionSession();
  return <AppShell execution={execution} />;
}

function AppShell({ execution }: { execution?: ReturnType<typeof useExecutionSession> }) {
  const { route, page, notice, setNotice } = useApp();
  const [nav, setNav] = useState(false);
  const ticketOpen = route.view === "ticket";
  const closeTicket = () => {
    closeTicketToChat(route.view === "ticket" ? route.fromChatId : undefined);
  };

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 5000);
    return () => clearTimeout(timer);
  }, [notice, setNotice]);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Sidebar open={nav} onClose={() => setNav(false)} />
      <div className="mobile-topbar">
        <button className="icon-button" aria-label="Open navigation" onClick={() => setNav(true)}>
          <Menu size={22} />
        </button>
        <strong>Ethereum AI Wallet Agent</strong>
      </div>
      <main id="main" className={page === "Chat" && !ticketOpen ? "main chat-main" : "main secondary-main"}>
        <LiveChat visible={page === "Chat" && !ticketOpen} execution={execution} />
        {ticketOpen ? (
          <div className="page-content">
            <ExecutionView onClose={closeTicket} execution={execution} />
          </div>
        ) : page !== "Chat" ? (
          <div className="page-content" key={page}>
            {page === "Activity" ? <ActivityPage revision={execution?.activityRevision} /> : page === "Permissions" ? <PermissionsPage /> : <PhonebookPage />}
          </div>
        ) : null}
      </main>
      {notice && (
        <div className="toast" role="status">
          <span>{notice}</span>
          <button className="icon-button" onClick={() => setNotice("")} aria-label="Dismiss notification">
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
