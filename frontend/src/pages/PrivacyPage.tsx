import { useState } from "react";
import {
  ArrowUpRight,
  Database,
  Download,
  Globe,
  LockKeyhole,
  Monitor,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { privacyService } from "../services/privacyService";
import { useResource } from "../hooks/useResource";
import {
  Badge,
  downloadJson,
  ErrorState,
  Loading,
  Modal,
  Section,
} from "../components/common/UI";
import { useApp } from "../app/AppContext";
const exposure = [
  {
    icon: Monitor,
    title: "Kept locally",
    text: "Contact aliases, placeholder mappings, and interface preferences.",
  },
  {
    icon: ShieldCheck,
    title: "Sent to the AI model",
    text: "Sanitized messages and the minimum context needed for your request.",
  },
  {
    icon: Globe,
    title: "Shared with providers",
    text: "Public addresses and queries, only with the required service permission.",
  },
  {
    icon: Database,
    title: "Public on the blockchain",
    text: "Signed transaction details, addresses, amounts, and contract inputs.",
  },
];
export function PrivacyPage() {
  const { notify, setPage } = useApp();
  const { data, setData, loading, error, reload } = useResource(
    privacyService.get,
  );
  const [busy, setBusy] = useState(""),
    [failure, setFailure] = useState(""),
    [confirm, setConfirm] = useState(false),
    [retention, setRetention] = useState(false);
  async function clear(action: "clear-local" | "clear-expired") {
    setBusy(action);
    setFailure("");
    try {
      setData(await privacyService.clear(action));
      setConfirm(false);
      notify(
        action === "clear-local"
          ? "Local mappings cleared"
          : "Expired mappings cleared",
      );
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  if (loading) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Privacy</h1>
          <p>Understand where your information goes.</p>
        </div>
        <span className="icon-tile">
          <LockKeyhole size={23} />
        </span>
      </div>
      <Section
        title="Information exposure"
        description="Every destination, explained."
      >
        <div className="exposure-grid">
          {exposure.map(({ icon: Icon, title, text }) => (
            <div className="exposure-item" key={title}>
              <Icon size={22} />
              <h3>{title}</h3>
              <p>{text}</p>
            </div>
          ))}
        </div>
      </Section>
      <Section
        title="Local data controls"
        description="Manage temporary mappings without exposing protected values."
      >
        <div className="mapping-counts">
          {Object.entries(data.counts).map(([category, count]) => (
            <div key={category}>
              <strong>{count}</strong>
              <span>{category}</span>
            </div>
          ))}
        </div>
        <div className="control-list">
          <button onClick={() => setRetention(true)}>
            View local retention policy
            <ArrowUpRight size={16} />
          </button>
          <button disabled={!!busy} onClick={() => void clear("clear-expired")}>
            {busy === "clear-expired" ? "Clearing…" : "Clear expired mappings"}
            <Trash2 size={16} />
          </button>
          <button disabled={!!busy} onClick={() => setConfirm(true)}>
            Clear all local mappings
            <Trash2 size={16} />
          </button>
          <button
            disabled={!!busy}
            onClick={async () => {
              setBusy("export");
              setFailure("");
              try {
                downloadJson(
                  "sanitized-privacy-report.json",
                  await privacyService.report(),
                );
                notify("Sanitized report exported");
              } catch (e) {
                setFailure((e as Error).message);
              } finally {
                setBusy("");
              }
            }}
          >
            {busy === "export"
              ? "Preparing report…"
              : "Export sanitized privacy report"}
            <Download size={16} />
          </button>
        </div>
        <p className="warning subtle">
          Clearing local information does not remove previously published
          blockchain data.
        </p>
        {failure && <ErrorState error={failure} />}
      </Section>
      <Section
        title="External data sharing"
        description="A new service must ask for contextual permission."
      >
        {data.services.map((service) => (
          <div className="setting-row" key={service.id}>
            <span>{service.name}</span>
            <Badge tone="muted">{service.status}</Badge>
          </div>
        ))}
        <button className="text-button" onClick={() => setPage("Permissions")}>
          Manage access permissions
          <ArrowUpRight size={15} />
        </button>
      </Section>
      <Section title="Privacy activity">
        {data.activity.map((text, i) => (
          <div className="privacy-event" key={`${text}-${i}`}>
            <span className="tiny-dot" />
            {text}
          </div>
        ))}
        <button className="text-button" onClick={() => setPage("Activity")}>
          View all activity
          <ArrowUpRight size={15} />
        </button>
      </Section>
      {retention && (
        <Modal title="Local retention" onClose={() => setRetention(false)}>
          <p>{data.retention}</p>
          <p>
            Reports include only categories and counts. Protected entity values,
            private keys, and seed phrases are never included.
          </p>
          <button
            onClick={() => {
              setRetention(false);
              setPage("Settings");
            }}
          >
            Configure placeholder TTL
          </button>
        </Modal>
      )}
      {confirm && (
        <Modal title="Clear local mappings?" onClose={() => setConfirm(false)}>
          <p>
            All temporary placeholder mappings will be removed. This cannot
            remove public blockchain records.
          </p>
          {failure && <ErrorState error={failure} />}
          <div className="modal-actions">
            <button onClick={() => setConfirm(false)}>Keep mappings</button>
            <button
              className="danger-button"
              disabled={!!busy}
              onClick={() => void clear("clear-local")}
            >
              {busy ? "Clearing…" : "Clear mappings"}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
