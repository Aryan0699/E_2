import { useCallback, useEffect, useMemo, useState } from "react";
import { Ellipsis } from "lucide-react";
import {
  ArrowUpRight,
  Ban,
  BookUser,
  Pencil,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useResource } from "../hooks/useResource";
import { phonebookService } from "../services/phonebookService";
import { useApp } from "../app/AppContext";
import type { BlockedContact, Contact } from "../types";
import {
  Badge,
  CopyButton,
  Empty,
  ErrorState,
  Field,
  Loading,
  Modal,
  shortAddress,
} from "../components/common/UI";
import { RequireSession } from "../features/auth/RequireSession";

const blank: Omit<Contact, "id"> = {
  name: "",
  address: "",
  ens: "",
  network: "Ethereum Mainnet",
  note: "",
};

const blankBlock = {
  address: "",
  name: "",
};

export function PhonebookPage() {
  return (
    <RequireSession page="Phonebook">
      <Phonebook />
    </RequireSession>
  );
}

function Phonebook() {
  const { setPage, setRecipient, notify } = useApp();
  const { data, setData, error, loading, reload } = useResource(
    phonebookService.list,
  );

  const [tab, setTab] = useState<"contacts" | "blocked">("contacts");
  const [blockedList, setBlockedList] = useState<BlockedContact[]>([]);
  const [blockedLoading, setBlockedLoading] = useState(false);

  const [query, setQuery] = useState("");
  const [edit, setEdit] = useState<Contact | null>(null);
  const [form, setForm] = useState(blank);
  const [show, setShow] = useState(false);
  const [showBlockModal, setShowBlockModal] = useState(false);
  const [blockForm, setBlockForm] = useState(blankBlock);
  const [detail, setDetail] = useState<Contact | null>(null);
  const [remove, setRemove] = useState<Contact | null>(null);
  const [confirmBlock, setConfirmBlock] = useState<Contact | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");

  const loadBlocked = useCallback(async () => {
    try {
      setBlockedLoading(true);
      const list = await phonebookService.listBlocked();
      setBlockedList(list);
    } catch (e) {
      console.warn("Could not load blocked list:", e);
    } finally {
      setBlockedLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBlocked();
  }, [loadBlocked]);

  const blockedAddresses = useMemo(
    () => new Set(blockedList.map((b) => b.blockedAddress.toLowerCase())),
    [blockedList],
  );

  const filteredContacts = (data || []).filter((c) =>
    `${c.name} ${c.address} ${c.ens} ${c.note}`
      .toLowerCase()
      .includes(query.toLowerCase()),
  );

  const filteredBlocked = blockedList.filter((b) =>
    `${b.name ?? ""} ${b.blockedAddress}`
      .toLowerCase()
      .includes(query.toLowerCase()),
  );

  async function save() {
    if (!form.name || /\s/u.test(form.name.normalize('NFKC'))) {
      setFormError('Use a contact name without spaces or other whitespace.');
      return;
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(form.address)) {
      setFormError(
        "Enter a valid Ethereum address: 0x followed by 40 hexadecimal characters.",
      );
      return;
    }
    setBusy(true);
    setFormError("");
    try {
      const c = edit
        ? await phonebookService.update(edit.id, form)
        : await phonebookService.create(form);
      setData((list) =>
        edit
          ? (list || []).map((old) => (old.id === c.id ? c : old))
          : [...(list || []), c],
      );
      setShow(false);
      notify("Contact saved");
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleBlock(address: string, name?: string) {
    if (name && /\s/u.test(name.normalize('NFKC'))) {
      setFormError('Use a blocked-list name without spaces or other whitespace.');
      return;
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
      setFormError("Enter a valid 0x Ethereum address.");
      return;
    }
    setBusy(true);
    setFormError("");
    try {
      await phonebookService.block(address, name);
      await loadBlocked();
      setShowBlockModal(false);
      setConfirmBlock(null);
      notify("Contact added to blocked list");
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleUnblock(address: string) {
    setBusy(true);
    try {
      await phonebookService.unblock(address);
      await loadBlocked();
      notify("Contact removed from blocked list");
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (loading && blockedLoading) return <Loading />;
  if (error) return <ErrorState error={error} retry={reload} />;

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Phonebook</h1>
          <p>Familiar names. Verified destinations. Blocked recipients.</p>
        </div>
        <div style={{ display: "flex", gap: "8px" }}>
          {tab === "contacts" ? (
            <button
              className="primary"
              onClick={() => {
                setEdit(null);
                setForm(blank);
                setFormError("");
                setShow(true);
              }}
            >
              <Plus size={17} />
              Add contact
            </button>
          ) : (
            <button
              className="primary"
              onClick={() => {
                setBlockForm(blankBlock);
                setFormError("");
                setShowBlockModal(true);
              }}
            >
              <Ban size={17} />
              Block address
            </button>
          )}
        </div>
      </div>

      <div className="pb-toolbar">
        <div className="segmented" role="tablist" aria-label="Phonebook view">
          <button role="tab" aria-selected={tab === "contacts"} className={tab === "contacts" ? "active" : ""} onClick={() => setTab("contacts")}>
            All ({data?.length ?? 0})
          </button>
          <button role="tab" aria-selected={tab === "blocked"} className={tab === "blocked" ? "active" : ""} onClick={() => setTab("blocked")}>
            Blocked ({blockedList.length})
          </button>
        </div>
        <label className="pb-search">
          <Search size={16} />
          <input
            aria-label={tab === "contacts" ? "Search contacts" : "Search blocked"}
            placeholder={tab === "contacts" ? "Search name, ENS or 0x address…" : "Search blocked addresses…"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>

      {tab === "contacts" ? (
        <div className="pb-list">
          {filteredContacts.map((c) => {
            const isBlocked = blockedAddresses.has(c.address.toLowerCase());
            return (
              <div className={`pb-row ${isBlocked ? "blocked" : ""}`} key={c.id}>
                <button className="pb-main" onClick={() => setDetail(c)}>
                  <span className="pb-avatar" style={avatarStyle(c.address, isBlocked)}>{initials(c.name)}</span>
                  <span className="pb-text">
                    <span className="pb-name">
                      <strong>{c.name}</strong>
                      {isBlocked ? <Badge tone="red">Blocked</Badge> : c.ens ? <span className="pb-tag">ENS · {c.ens}</span> : null}
                    </span>
                    <small>
                      <span className="mono">{shortAddress(c.address)}</span>
                      {isBlocked ? <span className="pb-danger"> · Assistant can't send to this address</span> : c.note ? <span> · {c.note}</span> : null}
                    </small>
                  </span>
                </button>
                <div className="pb-actions">
                  <CopyButton value={c.address} />
                  {isBlocked ? (
                    <button className="pb-unblock" disabled={busy} onClick={() => void handleUnblock(c.address)}>Unblock</button>
                  ) : (
                    <button className="pb-send" onClick={() => { setRecipient(c.address); setPage("Chat"); }}>
                      Send ETH <ArrowUpRight size={14} />
                    </button>
                  )}
                  <RowMenu label={c.name} items={[
                    { label: "Edit", icon: <Pencil size={15} />, onClick: () => { setEdit(c); setForm(c); setFormError(""); setShow(true); } },
                    isBlocked
                      ? { label: "Unblock", icon: <Ban size={15} />, onClick: () => void handleUnblock(c.address) }
                      : { label: "Block", icon: <Ban size={15} />, danger: true, onClick: () => { setFormError(""); setConfirmBlock(c); } },
                    { label: "Delete", icon: <Trash2 size={15} />, danger: true, onClick: () => { setFormError(""); setRemove(c); } },
                  ]} />
                </div>
              </div>
            );
          })}
          {!filteredContacts.length && (
            <Empty>
              <BookUser size={28} />
              <p>{query ? "No contacts found. Try another search." : "Your phonebook is empty. Add your first contact."}</p>
            </Empty>
          )}
        </div>
      ) : (
        <div className="pb-list">
          {filteredBlocked.map((b) => (
            <div className="pb-row blocked" key={b.blockedAddress}>
              <div className="pb-main">
                <span className="pb-avatar" style={avatarStyle(b.blockedAddress, true)}><ShieldAlert size={17} /></span>
                <span className="pb-text">
                  <span className="pb-name"><strong>{b.name || "Blocked address"}</strong><Badge tone="red">Blocked</Badge></span>
                  <small><span className="mono">{shortAddress(b.blockedAddress)}</span><span className="pb-danger"> · Assistant can't send to this address</span></small>
                </span>
              </div>
              <div className="pb-actions">
                <CopyButton value={b.blockedAddress} />
                <button className="pb-unblock" disabled={busy} onClick={() => void handleUnblock(b.blockedAddress)}>Unblock</button>
              </div>
            </div>
          ))}
          {!filteredBlocked.length && (
            <Empty>
              <Ban size={28} />
              <p>{query ? "No blocked addresses match your search." : "Nothing is blocked. The assistant can send to any address your limits allow."}</p>
            </Empty>
          )}
        </div>
      )}

      {show && (
        <Modal
          title={edit ? "Edit contact" : "Add a contact"}
          onClose={() => setShow(false)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <Field label="Contact name">
              <input
                required
                maxLength={60}
                autoComplete="name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </Field>
            <Field label="Wallet address">
              <input
                required
                placeholder="0x…"
                spellCheck={false}
                value={form.address}
                onChange={(e) => setForm({ ...form, address: e.target.value })}
              />
            </Field>
            {formError && <ErrorState error={formError} />}
            <div className="modal-actions">
              <button type="button" onClick={() => setShow(false)}>
                Cancel
              </button>
              <button className="primary" disabled={busy} type="submit">
                {busy ? "Saving…" : "Save contact"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {showBlockModal && (
        <Modal title="Block address" onClose={() => setShowBlockModal(false)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleBlock(blockForm.address, blockForm.name);
            }}
          >
            <Field label="Target address to block">
              <input
                required
                placeholder="0x…"
                spellCheck={false}
                value={blockForm.address}
                onChange={(e) =>
                  setBlockForm({ ...blockForm, address: e.target.value })
                }
              />
            </Field>
            <Field label="Label / Name (optional)">
              <input
                placeholder="e.g. phishing"
                value={blockForm.name}
                onChange={(e) =>
                  setBlockForm({ ...blockForm, name: e.target.value })
                }
              />
            </Field>
            {formError && <ErrorState error={formError} />}
            <div className="modal-actions">
              <button type="button" onClick={() => setShowBlockModal(false)}>
                Cancel
              </button>
              <button className="danger-button" disabled={busy} type="submit">
                {busy ? "Blocking…" : "Block recipient"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {confirmBlock && (
        <Modal
          title={`Block ${confirmBlock.name}?`}
          onClose={() => setConfirmBlock(null)}
        >
          <p>
            Blocking <code>{confirmBlock.name}</code> ({confirmBlock.address})
            will prevent the AI agent from sending any transactions or interacting
            with this recipient under your policy rules.
          </p>
          {formError && <ErrorState error={formError} />}
          <div className="modal-actions">
            <button onClick={() => setConfirmBlock(null)}>Cancel</button>
            <button
              className="danger-button"
              disabled={busy}
              onClick={() => void handleBlock(confirmBlock.address, confirmBlock.name)}
            >
              {busy ? "Blocking…" : `Block ${confirmBlock.name}`}
            </button>
          </div>
        </Modal>
      )}

      {detail && (
        <Modal title={detail.name} onClose={() => setDetail(null)}>
          <dl className="detail-list">
            <dt>Wallet address</dt>
            <dd className="break-all">
              {detail.address}
              <CopyButton value={detail.address} />
            </dd>
            <dt>Status</dt>
            <dd>
              {blockedAddresses.has(detail.address.toLowerCase()) ? (
                <Badge tone="red">Blocked</Badge>
              ) : (
                <Badge tone="green">Allowed</Badge>
              )}
            </dd>
          </dl>
          {!blockedAddresses.has(detail.address.toLowerCase()) ? (
            <button
              className="primary"
              onClick={() => {
                setRecipient(detail.address);
                setPage("Chat");
              }}
            >
              Send to {detail.name}
              <ArrowUpRight size={16} />
            </button>
          ) : (
            <button
              className="danger-button"
              onClick={() => void handleUnblock(detail.address)}
            >
              Unblock {detail.name}
            </button>
          )}
        </Modal>
      )}

      {remove && (
        <Modal title={`Delete ${remove.name}?`} onClose={() => setRemove(null)}>
          <p>This removes the contact from your phonebook.</p>
          {formError && <ErrorState error={formError} />}
          <div className="modal-actions">
            <button onClick={() => setRemove(null)}>Keep contact</button>
            <button
              className="danger-button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await phonebookService.remove(remove.id);
                  setData((list) =>
                    (list || []).filter((c) => c.id !== remove.id),
                  );
                  setRemove(null);
                  notify("Contact deleted");
                } catch (e) {
                  setFormError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Deleting…" : "Delete contact"}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

/** Two initials from the contact name ("alice.eth" → "AL", "rent landlord" → "RL"). */
function initials(name: string): string {
  const words = name.replace(/\.eth$/i, "").split(/[\s._-]+/).filter(Boolean);
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}

/** A ring colour picked from the address, so each contact keeps the same avatar. */
function avatarStyle(address: string, blocked: boolean) {
  if (blocked) return { borderColor: "var(--status-danger)", color: "var(--status-danger-text)" };
  const hue = parseInt(address.slice(2, 6), 16) % 360;
  return { borderColor: `hsl(${hue} 70% 60%)`, color: "var(--text)" };
}

function RowMenu({ label, items }: {
  label: string;
  items: { label: string; icon: React.ReactNode; danger?: boolean; onClick: () => void }[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="pb-menu" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <button className="icon-button" aria-label={`Options for ${label}`} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Ellipsis size={18} />
      </button>
      {open && (
        <div className="popover-menu pb-popover" role="menu">
          {items.map((item) => (
            <button key={item.label} role="menuitem" className={item.danger ? "danger" : ""} onClick={() => { setOpen(false); item.onClick(); }}>
              {item.icon} {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
