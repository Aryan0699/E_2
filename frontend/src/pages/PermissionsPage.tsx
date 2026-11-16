import { useEffect, useState } from "react";
import { KeyRound, ShieldCheck } from "lucide-react";
import { permissionsService } from "../services/permissionsService";
import type { PermissionValue, Restrictions } from "../types";
import {
  Badge,
  Empty,
  ErrorState,
  Field,
  Loading,
  Modal,
  Section,
  shortAddress,
} from "../components/common/UI";
import { useApp } from "../app/AppContext";
import { EmergencyPause } from "./SettingsPage";
const values: { value: PermissionValue; label: string }[] = [
  { value: "deny", label: "Deny" },
  { value: "ask", label: "Ask every time" },
  { value: "task", label: "Allow for this task" },
  { value: "session", label: "Allow for this session" },
  { value: "persistent", label: "Allow until revoked" },
];
export function PermissionsPage() {
  const { restrictions, permissions: perms } = useApp();
  const [saving, setSaving] = useState(""),
    [error, setError] = useState(""),
    [success, setSuccess] = useState(""),
    [form, setForm] = useState<Restrictions | null>(null),
    [revoke, setRevoke] = useState<string | null>(null);
  useEffect(() => {
    if (restrictions.data) setForm(restrictions.data);
  }, [restrictions.data]);
  async function change(id: string, value: PermissionValue) {
    setSaving(id);
    setError("");
    setSuccess("");
    try {
      const p = await permissionsService.update(id, value);
      perms.setData((list) =>
        (list || []).map((old) => (old.id === id ? p : old)),
      );
      setSuccess("Permission saved");
      setRevoke(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving("");
    }
  }
  if (perms.loading || restrictions.loading) return <Loading />;
  if (perms.error || restrictions.error)
    return (
      <ErrorState
        error={perms.error || restrictions.error}
        retry={() => {
          void perms.reload();
          void restrictions.reload();
        }}
      />
    );
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Permissions</h1>
          <p>Set clear boundaries for your agent.</p>
        </div>
        <span className="icon-tile">
          <ShieldCheck size={24} />
        </span>
      </div>
      <div className="info-banner">
        <KeyRound size={21} />
        <span>
          Your agent can prepare and request. Your wallet always approves and
          signs.
        </span>
      </div>
      {error && <ErrorState error={error} />}
      <div className="save-status" role="status">
        {saving ? "Saving to backend…" : success}
      </div>
      {(["Information access", "Actions"] as const).map((group) => (
        <Section
          key={group}
          title={group}
          description={
            group === "Information access"
              ? "Choose what your agent can read."
              : "Control which actions the agent may prepare or request."
          }
        >
          {perms.data
            ?.filter((p) => p.group === group)
            .map((p) => (
              <div className="setting-row permission-row" key={p.id}>
                <label htmlFor={p.id}>
                  {p.name}
                  <small>
                    {p.group === "Actions" && p.name.includes("signature")
                      ? "EOA approval required for every signature"
                      : p.scope}
                  </small>
                </label>
                <select
                  id={p.id}
                  value={p.value}
                  disabled={!!saving}
                  onChange={(e) =>
                    void change(p.id, e.target.value as PermissionValue)
                  }
                >
                  {values.map((v) => (
                    <option key={v.value} value={v.value}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>
            ))}
        </Section>
      ))}
      {form && (
        <Section
          title="Spending & execution"
          description="Limits are enforced by the backend before a signing request."
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setSaving("restrictions");
              setError("");
              setSuccess("");
              try {
                const r = await permissionsService.updateRestrictions(form);
                restrictions.setData(r);
                setForm(r);
                setSuccess("Restrictions saved");
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setSaving("");
              }
            }}
          >
            <div className="form-grid">
              {(
                [
                  {
                    key: "maxTransaction",
                    label: "Per-transaction limit (ETH)",
                  },
                  { key: "dailyLimit", label: "Daily spending limit (ETH)" },
                  { key: "maxAllowance", label: "Maximum token allowance" },
                  { key: "maxGas", label: "Maximum gas cost (ETH)" },
                  { key: "maxSlippage", label: "Maximum swap slippage (%)" },
                ] as const
              ).map((f) => (
                <Field key={f.key} label={f.label}>
                  <input
                    type="number"
                    min={0}
                    max={f.key === "maxSlippage" ? 100 : undefined}
                    step="any"
                    value={form[f.key]}
                    onChange={(e) =>
                      setForm({ ...form, [f.key]: Number(e.target.value) })
                    }
                  />
                </Field>
              ))}
              <Field label="High-risk operations">
                <select
                  value={form.highRisk}
                  onChange={(e) =>
                    setForm({ ...form, highRisk: e.target.value })
                  }
                >
                  <option>Block</option>
                  <option>Require review</option>
                </select>
              </Field>
            </div>
            {(
              [
                { key: "allowedRecipients", label: "Allowed recipients" },
                { key: "blockedRecipients", label: "Blocked recipients" },
                { key: "contracts", label: "Allowed contracts" },
                { key: "functions", label: "Allowed contract functions" },
                { key: "chains", label: "Allowed chain IDs" },
              ] as const
            ).map((f) => (
              <Field key={f.key} label={f.label} hint="Comma-separated values">
                <input
                  value={form[f.key]}
                  onChange={(e) =>
                    setForm({ ...form, [f.key]: e.target.value })
                  }
                  placeholder={
                    f.key === "chains" ? "1, 11155111" : "Not configured"
                  }
                />
              </Field>
            ))}
            <Field label="Default permission duration">
              <select
                value={form.duration}
                onChange={(e) => setForm({ ...form, duration: e.target.value })}
              >
                {[
                  "Once",
                  "Current task",
                  "Current session",
                  "Until revoked",
                ].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </Field>
            <button className="primary" disabled={!!saving} type="submit">
              {saving === "restrictions" ? "Saving…" : "Save restrictions"}
            </button>
          </form>
        </Section>
      )}
      <Section
        title="Active grants"
        description="Review scope and expiry, or revoke access at any time."
      >
        {perms.data
          ?.filter((p) => !["deny", "ask"].includes(p.value))
          .map((p) => (
            <div className="grant-row" key={p.id}>
              <div>
                <strong>{p.name}</strong>
                <small>
                  {p.scope} · {p.expiry}
                </small>
                <small>Account {shortAddress(p.account)}</small>
              </div>
              <Badge tone="green">Active</Badge>
              <button
                disabled={!!saving}
                className="text-button"
                onClick={() => setRevoke(p.id)}
              >
                Revoke
              </button>
            </div>
          ))}
        {!perms.data?.some((p) => !["deny", "ask"].includes(p.value)) && (
          <Empty>No active permission grants.</Empty>
        )}
      </Section>
      <EmergencyPause />
      {revoke && (
        <Modal title="Revoke this permission?" onClose={() => setRevoke(null)}>
          <p>
            The agent will lose this grant. You can allow access again later.
          </p>
          {error && <ErrorState error={error} />}
          <div className="modal-actions">
            <button onClick={() => setRevoke(null)}>Keep permission</button>
            <button
              className="danger-button"
              disabled={!!saving}
              onClick={() => void change(revoke, "deny")}
            >
              {saving ? "Revoking…" : "Revoke permission"}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
