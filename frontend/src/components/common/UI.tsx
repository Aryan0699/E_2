import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Check, Copy, LoaderCircle, X, AlertCircle } from "lucide-react";
export function SanctumLogo({ className = "" }: { className?: string }) {
  return (
    <img
      src="/sanctum-logo.png"
      alt="Sanctum"
      className={`sanctum-logo ${className}`}
    />
  );
}
export function EthMark({ className = "" }: { className?: string }) {
  return (
    <svg
      className={`eth-mark ${className}`}
      viewBox="0 0 32 50"
      fill="none"
      aria-label="Ethereum"
    >
      <path d="M16 0 0 27l16 9 16-9L16 0Z" fill="#819ddd" />
      <path d="m16 0 16 27-16 9V0Z" fill="#536da9" />
      <path d="m0 30 16 20V39L0 30Z" fill="#91afea" />
      <path d="m32 30-16 20V39l16-9Z" fill="#4b65a4" />
      <path d="m0 27 16-7v16L0 27Z" fill="#b8cafa" />
      <path d="m32 27-16-7v16l16-9Z" fill="#7893d0" />
    </svg>
  );
}
export function CopyButton({ value, label = "Copy address" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="icon-button copy-button"
      title={copied ? "Copied" : label}
      aria-label={copied ? "Copied" : label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? <Check size={16} /> : <Copy size={16} />}
    </button>
  );
}
export function Badge({
  children,
  tone = "blue",
}: {
  children: ReactNode;
  tone?: string;
}) {
  return <span className={`badge ${tone}`}>{children}</span>;
}
export function Loading() {
  return (
    <div className="loading" role="status">
      <LoaderCircle className="spin" size={21} /> Loading your workspace…
    </div>
  );
}
export function ErrorState({
  error,
  retry,
  action,
}: {
  error: string;
  retry?: () => void;
  /** A fix the user can jump to, e.g. "Open API keys" when no model key is set up. */
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className="error-state" role="alert">
      <AlertCircle size={18} />
      <span>{error}</span>
      {action && (
        <button className="text-button" onClick={action.onClick}>
          {action.label}
        </button>
      )}
      {retry && (
        <button className="text-button" onClick={retry}>
          Retry
        </button>
      )}
    </div>
  );
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty-state">{children}</div>;
}
export function Modal({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const id = useId();
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement;
    ref.current?.focus();
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
      if (e.key === "Tab") {
        const els = ref.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
        );
        if (!els?.length) return;
        const first = els[0],
          last = els[els.length - 1];
        if (
          e.shiftKey &&
          (document.activeElement === first ||
            document.activeElement === ref.current)
        ) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", handler);
    return () => {
      document.removeEventListener("keydown", handler);
      previous?.focus();
    };
  }, []);
  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        className="modal card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        tabIndex={-1}
      >
        <header>
          <h2 id={id}>{title}</h2>
          <button
            className="icon-button"
            aria-label="Close dialog"
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}
export function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="card settings-section">
      <div className="section-heading">
        <h2>{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {children}
    </section>
  );
}
export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}
export function downloadJson(name: string, data: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export const shortAddress = (v: string) => `${v.slice(0, 6)}…${v.slice(-4)}`;
