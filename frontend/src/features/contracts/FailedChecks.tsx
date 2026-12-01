import type { FailedCheck } from "./api";

/** Each failed check: what it looked for, what a safe contract does, what this one does, and why that is a threat. */
export function FailedChecks({ checks }: { checks: readonly FailedCheck[] }) {
  if (checks.length === 0) {
    return <p className="notice">No High or Medium security checks failed. Automated checks are not an audit.</p>;
  }
  return (
    <section aria-label="Failed security checks">
      <p>
        <strong>{checks.length} security check{checks.length > 1 ? "s" : ""} failed</strong>{" "}
        <span className="muted">(automated scanners can report false positives)</span>
      </p>
      {checks.map((c, i) => (
        <div key={i} className={c.impact === "High" ? "notice warn" : "notice"} style={{ marginBottom: 8 }}>
          <p>
            <strong>[{c.impact} risk] {c.whatItChecks}</strong>
          </p>
          <p><strong>Expected:</strong> {c.expected}</p>
          <p><strong>What this contract does:</strong> {c.actual}</p>
          <p><strong>Why this is a threat:</strong> {c.whyThreat}</p>
        </div>
      ))}
    </section>
  );
}
