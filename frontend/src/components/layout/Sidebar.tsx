import {
  Activity,
  BookUser,
  ChevronLeft,
  FlaskConical,
  Layers,
  MessageCircle,
  Settings,
  ShieldCheck,
  X,
} from "lucide-react";
import type { Page } from "../../types";
import { EthMark } from "../common/UI";
import { useApp } from "../../app/AppContext";
import { apiMode } from "../../services/apiClient";
const links = [
  { name: "Chat", icon: MessageCircle },
  { name: "Activity", icon: Activity },
  { name: "Permissions", icon: Layers },
  { name: "Phonebook", icon: BookUser },
  { name: "Privacy", icon: ShieldCheck },
  { name: "Settings", icon: Settings },
  { name: "Attack Lab", icon: FlaskConical },
] as const;
export function Sidebar({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { page, setPage } = useApp();
  return (
    <>
      <button
        className={`nav-scrim ${open ? "visible" : ""}`}
        onClick={onClose}
        aria-label="Close navigation"
      />
      <aside className={`sidebar ${open ? "mobile-open" : ""}`}>
        <div className="traffic-lights">
          <span />
          <span />
          <span />
          <button
            className="icon-button mobile-close"
            aria-label="Close navigation"
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </div>
        <button
          className="brand"
          onClick={() => {
            setPage("Chat");
            onClose();
          }}
        >
          <EthMark />
          <span>
            Ethereum
            <br />
            AI Wallet Agent
          </span>
        </button>
        <nav aria-label="Main navigation">
          {links.map(({ name, icon: Icon }) => (
            <button
              key={name}
              className={`nav-item ${page === name ? "active" : ""} ${name === "Attack Lab" ? "lab-link" : ""}`}
              aria-current={page === name ? "page" : undefined}
              onClick={() => {
                setPage(name as Page);
                onClose();
              }}
            >
              <Icon size={23} strokeWidth={1.6} />
              <span>{name}</span>
              {page === name && <span className="nav-active-dot" />}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="workspace-label">
            <span className="tiny-dot" />
            {apiMode === "mock" ? "Demo workspace" : "Connected workspace"}
          </div>
          <p>
            {apiMode === "mock"
              ? "Explore safely with sample data"
              : "Your approvals stay in your wallet"}
          </p>
          <button className="text-button" onClick={onClose}>
            <ChevronLeft size={15} />
            Ethereum AI · v1.0
          </button>
        </div>
      </aside>
    </>
  );
}
