import { useEffect, useState } from "react";
import { Menu, X } from "lucide-react";
import { useApp } from "./AppContext";
import { Sidebar } from "../components/layout/Sidebar";
import { ChatPage } from "../pages/ChatPage";
import { ActivityPage } from "../pages/ActivityPage";
import { PermissionsPage } from "../pages/PermissionsPage";
import { PhonebookPage } from "../pages/PhonebookPage";
import { ExecutionView, ticketIdFromUrl } from "../features/execution/ExecutionView";

export default function App() {
  const { page, notice, setNotice } = useApp();
  const [nav, setNav] = useState(false);
  // An execution ticket link (?ticket=<id>) opens the review-and-send screen in place of the current page.
  const [ticketOpen, setTicketOpen] = useState(() => ticketIdFromUrl() !== "");
  const closeTicket = () => setTicketOpen(false);
  // Choosing a page in the sidebar leaves the ticket screen.
  const [shownPage, setShownPage] = useState(page);
  if (page !== shownPage) {
    setShownPage(page);
    setTicketOpen(false);
  }
  // Once the ticket screen is closed, drop ?ticket= so a reload does not reopen it.
  useEffect(() => {
    if (!ticketOpen && ticketIdFromUrl()) window.history.replaceState(null, "", window.location.pathname);
  }, [ticketOpen]);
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
        {ticketOpen ? (
          <div className="page-content">
            <ExecutionView onClose={closeTicket} />
          </div>
        ) : page === "Chat" ? (
          <ChatPage />
        ) : (
          <div className="page-content" key={page}>
            {page === "Activity" ? <ActivityPage /> : page === "Permissions" ? <PermissionsPage /> : <PhonebookPage />}
          </div>
        )}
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
