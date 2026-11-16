import { useState } from "react";
import {
  ArrowUpRight,
  BookUser,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { useResource } from "../hooks/useResource";
import { phonebookService } from "../services/phonebookService";
import { useApp } from "../app/AppContext";
import type { Contact } from "../types";
import {
  CopyButton,
  Empty,
  ErrorState,
  Field,
  Loading,
  Modal,
  shortAddress,
} from "../components/common/UI";
const blank: Omit<Contact, "id"> = {
  name: "",
  address: "",
  ens: "",
  network: "Ethereum Mainnet",
  note: "",
};
export function PhonebookPage() {
  const { setPage, setRecipient, notify } = useApp();
  const { data, setData, error, loading, reload } = useResource(
    phonebookService.list,
  );
  const [query, setQuery] = useState(""),
    [edit, setEdit] = useState<Contact | null>(null),
    [form, setForm] = useState(blank),
    [show, setShow] = useState(false),
    [detail, setDetail] = useState<Contact | null>(null),
    [remove, setRemove] = useState<Contact | null>(null),
    [busy, setBusy] = useState(false),
    [formError, setFormError] = useState("");
  const filtered = (data || []).filter((c) =>
    `${c.name} ${c.address} ${c.ens} ${c.note}`
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  async function save() {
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
  if (loading) return <Loading />;
  if (error) return <ErrorState error={error} retry={reload} />;
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Phonebook</h1>
          <p>Familiar names. Verified destinations.</p>
        </div>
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
      </div>
      <div className="search-box">
        <Search size={19} />
        <input
          aria-label="Search contacts"
          placeholder="Search by name, ENS, or address…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span>{filtered.length} contacts</span>
      </div>
      <div className="card contacts-list">
        {filtered.map((c) => (
          <div className="contact-row" key={c.id}>
            <button className="contact-main" onClick={() => setDetail(c)}>
              <span className="contact-avatar">
                {c.name.charAt(0).toUpperCase()}
              </span>
              <span>
                <strong>{c.name}</strong>
                <small>{c.ens || shortAddress(c.address)}</small>
                <small>{c.note}</small>
              </span>
            </button>
            <div className="contact-actions">
              <CopyButton value={c.address} />
              <button
                className="icon-button"
                title="Edit contact"
                aria-label={`Edit ${c.name}`}
                onClick={() => {
                  setEdit(c);
                  setForm(c);
                  setFormError("");
                  setShow(true);
                }}
              >
                <Pencil size={17} />
              </button>
              <button
                className="icon-button"
                title="Delete contact"
                aria-label={`Delete ${c.name}`}
                onClick={() => {
                  setFormError("");
                  setRemove(c);
                }}
              >
                <Trash2 size={17} />
              </button>
              <button
                className="send-contact"
                onClick={() => {
                  setRecipient(c.address);
                  setPage("Chat");
                }}
              >
                Send
                <ArrowUpRight size={15} />
              </button>
            </div>
          </div>
        ))}
        {!filtered.length && (
          <Empty>
            <BookUser size={28} />
            <p>
              {query
                ? "No contacts found. Try another search."
                : "Your phonebook is empty. Add your first contact."}
            </p>
          </Empty>
        )}
      </div>
      <p className="page-footnote">
        Addresses are checked for format. ENS ownership must be verified by your
        backend.
      </p>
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
            <Field label="ENS name (optional)">
              <input
                placeholder="alice.eth"
                value={form.ens}
                onChange={(e) => setForm({ ...form, ens: e.target.value })}
              />
            </Field>
            <Field label="Network">
              <select
                value={form.network}
                onChange={(e) => setForm({ ...form, network: e.target.value })}
              >
                <option>Ethereum Mainnet</option>
                <option>Sepolia</option>
              </select>
            </Field>
            <Field label="Note (optional)">
              <textarea
                rows={2}
                value={form.note}
                maxLength={200}
                onChange={(e) => setForm({ ...form, note: e.target.value })}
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
      {detail && (
        <Modal title={detail.name} onClose={() => setDetail(null)}>
          <dl className="detail-list">
            <dt>Wallet address</dt>
            <dd className="break-all">
              {detail.address}
              <CopyButton value={detail.address} />
            </dd>
            <dt>ENS</dt>
            <dd>{detail.ens || "Not set"}</dd>
            <dt>Network</dt>
            <dd>{detail.network}</dd>
            <dt>Note</dt>
            <dd>{detail.note || "No note"}</dd>
          </dl>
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
