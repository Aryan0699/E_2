import { useMemo, useState } from "react";
import { Activity, BookUser, Ellipsis, LoaderCircle, PanelLeftClose, Plus, Search, Settings, SquarePen, Trash2, X } from "lucide-react";
import type { Page } from "../../types";
import type { Conversation } from "../../types";
import { Modal, SanctumLogo } from "../common/UI";
import { useApp } from "../../app/AppContext";
import { useChatNav } from "../../features/chat/chatNav";
import { ProfileMenu } from "./ProfileMenu";
import { WalletSwitcher } from "./WalletSwitcher";

const links = [
  { name: "Phonebook", icon: BookUser },
  { name: "Activity", icon: Activity },
] as const;

const DAY = 24 * 60 * 60 * 1000;

/** Groups chats like ChatGPT: Today, Yesterday, Previous 7 days, Previous 30 days, Older. */
function groupChats(chats: readonly Conversation[], now = Date.now()) {
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const groups: { label: string; chats: Conversation[] }[] = [
    { label: "Today", chats: [] },
    { label: "Yesterday", chats: [] },
    { label: "Previous 7 days", chats: [] },
    { label: "Previous 30 days", chats: [] },
    { label: "Older", chats: [] },
  ];
  for (const chat of chats) {
    const at = chat.updatedAt;
    const index = at === undefined ? 0
      : at >= startOfToday ? 0
      : at >= startOfToday - DAY ? 1
      : at >= startOfToday - 7 * DAY ? 2
      : at >= startOfToday - 30 * DAY ? 3
      : 4;
    groups[index].chats.push(chat);
  }
  return groups.filter((group) => group.chats.length > 0);
}

export function Sidebar({ open, onClose, onCollapse }: { open: boolean; onClose: () => void; onCollapse?: () => void }) {
  const { route, page, setPage } = useApp();
  const nav = useChatNav();
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [menuFor, setMenuFor] = useState<string>();
  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string }>();
  const [deleteTarget, setDeleteTarget] = useState<Conversation>();
  const [working, setWorking] = useState(false);
  const [actionError, setActionError] = useState("");

  const onChat = route.view === "chat";
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? nav.conversations.filter((c) => c.title.toLowerCase().includes(q)) : nav.conversations;
  }, [nav.conversations, query]);
  const groups = useMemo(() => groupChats(filtered), [filtered]);

  const startChat = () => {
    nav.newChat();
    if (!nav.ready) setPage("Chat");
    onClose();
  };

  const go = (next: Page) => {
    setPage(next);
    onClose();
  };

  async function submitRename() {
    if (!renameTarget || !renameTarget.title.trim() || working) return;
    setWorking(true);
    setActionError("");
    try {
      await nav.rename(renameTarget.id, renameTarget.title.trim());
      setRenameTarget(undefined);
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setWorking(false);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || working) return;
    setWorking(true);
    setActionError("");
    try {
      if (await nav.remove(deleteTarget.id)) setDeleteTarget(undefined);
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setWorking(false);
    }
  }

  return (
    <>
      <button className={`nav-scrim ${open ? "visible" : ""}`} onClick={onClose} aria-label="Close navigation" />
      <aside className={`sidebar ${open ? "mobile-open" : ""}`}>
        <div className="sidebar-top">
          <button className="sidebar-brand" onClick={() => go("Chat")} aria-label="Sanctum home" title="Sanctum">
            <SanctumLogo />
            <span>Sanctum</span>
          </button>
          <div className="sidebar-top-actions">
            <button className="icon-button mobile-only" aria-label="Close navigation" onClick={onClose}>
              <X size={20} />
            </button>
            {onCollapse && (
              <button className="icon-button desktop-only" aria-label="Close sidebar" title="Close sidebar" onClick={onCollapse}>
                <PanelLeftClose size={18} />
              </button>
            )}
            <button className="icon-button" aria-label="New chat" title="New chat" disabled={nav.newChatDisabled} onClick={startChat}>
              <SquarePen size={18} />
            </button>
          </div>
        </div>

        <div className="sidebar-actions">
          <button className="sidebar-row" disabled={nav.newChatDisabled} onClick={startChat}>
            <Plus size={17} />
            <span>New chat</span>
          </button>
          {searching ? (
            <label className="sidebar-search">
              <Search size={16} />
              <input
                autoFocus
                value={query}
                placeholder="Search chats"
                aria-label="Search chats"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setQuery("");
                    setSearching(false);
                  }
                }}
              />
              <button className="icon-button" aria-label="Clear search" onClick={() => { setQuery(""); setSearching(false); }}>
                <X size={15} />
              </button>
            </label>
          ) : (
            <button className="sidebar-row" onClick={() => setSearching(true)}>
              <Search size={17} />
              <span>Search chats</span>
            </button>
          )}
          {links.map(({ name, icon: Icon }) => (
            <button
              key={name}
              className={`sidebar-row ${page === name ? "active" : ""}`}
              aria-current={page === name ? "page" : undefined}
              onClick={() => go(name)}
            >
              <Icon size={17} />
              <span>{name}</span>
            </button>
          ))}
          <WalletSwitcher />
        </div>

        <nav className="sidebar-chats" aria-label="Chats">
          {nav.ready && query && filtered.length === 0 && <p className="sidebar-empty">No chats match “{query}”.</p>}
          {groups.map((group) => (
            <section key={group.label}>
              <div className="sidebar-group-header">
                <h3 className="sidebar-group">{group.label}</h3>
                {group.label === "Today" && (
                  <button
                    className="icon-button sidebar-group-action"
                    aria-label="New chat"
                    title="New chat"
                    disabled={nav.newChatDisabled}
                    onClick={startChat}
                  >
                    <SquarePen size={14} />
                  </button>
                )}
              </div>
              {group.chats.map((c) => {
                const active = onChat && nav.current === c.id;
                const running = nav.runningChatIds.includes(c.id);
                return (
                  <div
                    key={c.id}
                    className={`sidebar-chat ${active ? "active" : ""} ${menuFor === c.id ? "menu-open" : ""}`}
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget)) setMenuFor((id) => (id === c.id ? undefined : id));
                    }}
                  >
                    <button
                      className="sidebar-chat-title"
                      aria-current={active ? "page" : undefined}
                      aria-label={running ? `${c.title}, reply in progress` : undefined}
                      title={c.title}
                      onClick={() => {
                        nav.open(c.id);
                        onClose();
                      }}
                    >
                      {running && <LoaderCircle className="spin inline-block align-middle" size={13} aria-hidden="true" />} {c.title}
                    </button>
                    <button
                      className="icon-button sidebar-chat-menu"
                      aria-label={`Options for ${c.title}`}
                      aria-expanded={menuFor === c.id}
                      onClick={() => setMenuFor((id) => (id === c.id ? undefined : c.id))}
                    >
                      <Ellipsis size={16} />
                    </button>
                    {menuFor === c.id && (
                      <div className="popover-menu sidebar-chat-popover" role="menu">
                        <button role="menuitem" onClick={() => {
                          setMenuFor(undefined);
                          setActionError("");
                          setRenameTarget({ id: c.id, title: c.title.slice(0, 60) });
                        }}>
                          <SquarePen size={15} /> Rename
                        </button>
                        <button role="menuitem" className="danger" disabled={nav.busy} onClick={() => {
                          setMenuFor(undefined);
                          setActionError("");
                          setDeleteTarget(c);
                        }}>
                          <Trash2 size={15} /> Delete
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </section>
          ))}
        </nav>

        <div className="sidebar-footer sidebar-footer-row">
          <ProfileMenu onOpenSettings={() => go("Settings")} />
          <button className={`icon-button sidebar-settings ${page === "Settings" ? "active" : ""}`} aria-label="Settings" title="Settings"
            aria-current={page === "Settings" ? "page" : undefined} onClick={() => go("Settings")}>
            <Settings size={18} />
          </button>
        </div>
      </aside>

      {renameTarget && (
        <Modal title="Rename chat" onClose={() => { if (!working) setRenameTarget(undefined); }}>
          <form className="chat-rename-form" onSubmit={(event) => { event.preventDefault(); void submitRename(); }}>
            <label>
              Chat name
              <input autoFocus required maxLength={60} value={renameTarget.title} disabled={working}
                onChange={(event) => setRenameTarget({ ...renameTarget, title: event.target.value })} />
            </label>
            {actionError && <p className="notice warn" role="alert">{actionError}</p>}
            <div className="modal-actions">
              <button type="button" disabled={working} onClick={() => setRenameTarget(undefined)}>Cancel</button>
              <button type="submit" className="primary" disabled={working || !renameTarget.title.trim()}>
                {working ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {deleteTarget && (
        <Modal title="Delete chat?" onClose={() => { if (!working) setDeleteTarget(undefined); }}>
          <p>This permanently deletes “{deleteTarget.title}” and its chat history. Transaction activity will be kept.</p>
          {actionError && <p className="notice warn" role="alert">{actionError}</p>}
          <div className="modal-actions">
            <button type="button" disabled={working} onClick={() => setDeleteTarget(undefined)}>Cancel</button>
            <button type="button" className="danger-button" disabled={working || nav.busy} onClick={() => void confirmDelete()}>
              {working ? "Deleting…" : "Delete chat"}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

export function shortAddress(address: string) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** A two-colour gradient picked from the address, so each wallet has a stable avatar. */
export function identicon(address: string) {
  const a = parseInt(address.slice(2, 8), 16) % 360;
  const b = (a + 140) % 360;
  return { background: `linear-gradient(135deg, hsl(${a} 65% 58%), hsl(${b} 65% 48%))` };
}
