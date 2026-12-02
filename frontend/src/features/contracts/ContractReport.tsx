import { useEffect, useState } from "react";
import { AlertTriangle, Check, ChevronDown, FileCode, ShieldAlert, Wrench, X } from "lucide-react";
import { Loading, Modal } from "../../components/common/UI";
import { ApiError, request } from "../../services/apiClient";

/**
 * The test and security report for a generated contract, rendered from the stored report (GET /contracts/<id>).
 *
 * Nothing here is written by the assistant. The counts are the test runner's, the findings are Slither's, and each
 * failed check is explained with the sentence the test's own author wrote next to it ("intent"), so the report can
 * never say "nothing was found" for something that failed.
 */

/** A failed check, explained for the user (the explanation fields exist on newer reports only). */
export interface ExplainedTest {
  readonly name: string;
  readonly meaning: string;
  readonly severity: "high" | "medium" | "low";
  readonly kind?: "security" | "behaviour" | "setup";
  readonly expected?: string;
  readonly actual?: string;
  readonly impact?: string;
  readonly action?: string;
  /** What this test checks, in the test author's own words. Shown as the headline of a failure. */
  readonly intent?: string;
  /** The assertion message or revert reason from the test runner. Evidence, shown verbatim. */
  readonly reason?: string;
}

export interface SecurityFinding {
  readonly impact: "High" | "Medium";
  readonly check: string;
  readonly description: string;
}

export interface ContractRisk {
  readonly score: number;
  readonly level: "low" | "medium" | "high";
  readonly testsTotal: number;
  readonly testsPassed: number;
  readonly testsFailed?: number;
  readonly blindTests?: number;
  readonly slitherRan?: boolean;
  readonly failedTests: readonly ExplainedTest[];
  readonly securityFindings: readonly SecurityFinding[];
  readonly weaklyTestedFunctions: readonly string[];
  readonly untestedRequirements: readonly string[];
  readonly notes: readonly string[];
  readonly drivers?: readonly string[];
  readonly harnessFailures?: readonly string[];
  readonly harnessDetails?: readonly ExplainedTest[];
  readonly disclosures?: readonly string[];
}

/** GET /contracts/<id>: a generated contract's stored source files and report. */
export interface ContractSource {
  readonly id: string;
  readonly contractType: string;
  readonly origin: "openzeppelin" | "rag" | "user";
  readonly chainId: number;
  readonly createdAt: number;
  readonly sources: Record<string, string>;
  readonly risk: ContractRisk | null;
}

const LEVEL_TEXT = {
  low: "low risk",
  medium: "medium risk",
  high: "high risk",
} as const;

const KIND_LABEL = {
  security: "Security risk in the contract",
  behaviour: "Doesn't do what you asked",
  setup: "Test setup problem (not a contract bug)",
} as const;

/** One figure in the summary strip. `tone` colours only the number, so a zero never reads as alarming. */
function Stat({ label, value, tone = "plain", hint }: { label: string; value: string; tone?: "plain" | "good" | "bad"; hint?: string }) {
  return (
    <div className="contract-stat" title={hint}>
      <span className={`contract-stat-value ${tone}`}>{value}</span>
      <span className="contract-stat-label">{label}</span>
    </div>
  );
}

/** A failed check: what it was checking, what happened instead, and what it means for the deployed contract. */
function FailedCheck({ test }: { test: ExplainedTest }) {
  const [open, setOpen] = useState(false);
  const kind = test.kind ?? "behaviour";
  // The test author's own sentence is the headline wherever there is one; `meaning` is our fallback wording.
  const headline = test.intent?.trim() || test.meaning;
  return (
    <li className={`contract-check ${kind}`}>
      <button type="button" className="contract-check-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <X size={14} className="contract-check-icon" aria-hidden />
        <span className="contract-check-text">
          <strong>{headline}</strong>
          <small>{KIND_LABEL[kind]}</small>
        </span>
        <ChevronDown size={14} className={`contract-check-chevron ${open ? "open" : ""}`} aria-hidden />
      </button>
      {open && (
        <dl className="contract-check-detail">
          {test.intent && test.meaning !== test.intent && (
            <>
              <dt>What went wrong</dt>
              <dd>{test.meaning}</dd>
            </>
          )}
          {test.expected && (<><dt>Should happen</dt><dd>{test.expected}</dd></>)}
          {test.actual && (<><dt>What happened</dt><dd>{test.actual}</dd></>)}
          {test.impact && (<><dt>Effect on your contract</dt><dd>{test.impact}</dd></>)}
          {test.action && (<><dt>What to do</dt><dd>{test.action}</dd></>)}
          {test.reason && (<><dt>Test runner said</dt><dd><code className="contract-reason">{test.reason}</code></dd></>)}
          <dt>Test</dt>
          <dd><code>{test.name}</code></dd>
        </dl>
      )}
    </li>
  );
}

function Section({ title, icon, children }: { title: string; icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="contract-section">
      <h4>{icon}{title}</h4>
      {children}
    </section>
  );
}

/** The report card shown under the assistant's reply for the contract generated in that turn. */
export function ContractReportCard({ artifactId }: { artifactId: string }) {
  const [state, setState] = useState<{ loading: boolean; error?: string; data?: ContractSource }>({ loading: true });
  const [showCode, setShowCode] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setState({ loading: true });
    void request<ContractSource>(`/contracts/${encodeURIComponent(artifactId)}`)
      .then((data) => { if (!cancelled) setState({ loading: false, data }); })
      .catch((e: unknown) => {
        if (cancelled) return;
        setState({ loading: false, error: e instanceof ApiError && e.status === 404 ? "This contract is no longer stored." : (e as Error).message });
      });
    return () => { cancelled = true; };
  }, [artifactId]);

  if (state.loading) return <div className="contract-report loading"><Loading /></div>;
  if (state.error || !state.data) return <p className="notice warn">Could not load the contract report: {state.error}</p>;

  const contract = state.data;
  const risk = contract.risk;
  const sources = Object.entries(contract.sources);

  // Setup-broken tests are a problem with the generated TEST, never a contract bug, so they are never counted as
  // failures and never counted in the denominator of "x of y passed".
  const setupBroken = risk?.harnessDetails?.length ? risk.harnessDetails : [];
  const setupCount = risk?.harnessFailures?.length ?? setupBroken.length;
  const ran = risk ? Math.max(0, risk.testsTotal - setupCount) : 0;
  const failed = risk?.testsFailed ?? risk?.failedTests.length ?? 0;
  const highFindings = risk?.securityFindings.filter((f) => f.impact === "High").length ?? 0;

  return (
    <div className={`contract-report ${risk?.level ?? "none"}`}>
      <header className="contract-report-head">
        <div className="contract-report-title">
          <strong>{contract.contractType === "custom" ? "Generated contract" : contract.contractType}</strong>
          {risk && <span className={`risk-pill ${risk.level}`}>{LEVEL_TEXT[risk.level]}</span>}
        </div>
        <button type="button" className="text-button contract-show-code" onClick={() => setShowCode(true)}>
          <FileCode size={15} /> Show code
        </button>
      </header>

      {!risk ? (
        <p className="contract-report-note">
          This is a standard OpenZeppelin contract, so there are no generated tests to report. It will be simulated
          before you are asked to approve the deployment.
        </p>
      ) : (
        <>
          <div className="contract-stats">
            <Stat label="tests passed" value={`${risk.testsPassed}/${ran}`} tone={failed ? "bad" : "good"}
              hint="Behaviour tests that ran against the contract. Setup-broken tests are excluded." />
            <Stat label={failed === 1 ? "test failed" : "tests failed"} value={String(failed)} tone={failed ? "bad" : "good"} />
            <Stat label={risk.securityFindings.length === 1 ? "Slither finding" : "Slither findings"}
              value={risk.slitherRan === false ? "—" : String(risk.securityFindings.length)}
              tone={risk.securityFindings.length ? "bad" : "good"}
              hint={risk.slitherRan === false ? "Static analysis did not run." : `${highFindings} High, ${risk.securityFindings.length - highFindings} Medium`} />
            {setupCount > 0 && (
              <Stat label={setupCount === 1 ? "test broke in setup" : "tests broke in setup"} value={String(setupCount)}
                hint="The test failed while preparing, before it checked anything. Not a contract bug." />
            )}
          </div>

          {(risk.drivers?.length ?? 0) > 0 && (
            <p className="contract-report-note"><strong>Why this level:</strong> {risk.drivers!.join("; ")}.</p>
          )}

          {failed > 0 && (
            <Section title={`${failed} check${failed > 1 ? "s" : ""} failed`} icon={<X size={15} aria-hidden />}>
              <ul className="contract-checks">
                {risk.failedTests.map((t) => <FailedCheck key={t.name} test={t} />)}
              </ul>
            </Section>
          )}

          {risk.securityFindings.length > 0 && (
            <Section title={`Static analysis (Slither): ${risk.securityFindings.length} finding${risk.securityFindings.length > 1 ? "s" : ""}`} icon={<ShieldAlert size={15} aria-hidden />}>
              <ul className="contract-findings">
                {risk.securityFindings.map((f, i) => (
                  <li key={`${f.check}-${i}`} className={f.impact.toLowerCase()}>
                    <span className={`impact-tag ${f.impact.toLowerCase()}`}>{f.impact}</span>
                    <code>{f.check.replace(/[-_]/g, " ")}</code>
                    {f.description && <span className="contract-finding-text">{f.description}</span>}
                  </li>
                ))}
              </ul>
              <p className="contract-report-note muted">Automated scanners also report false positives.</p>
            </Section>
          )}

          {/* "Nothing was found" may only be said when something actually looked: with no scan this is not a
              green result, so it is shown as a plain note instead. */}
          {failed === 0 && risk.securityFindings.length === 0 && ran > 0 && (
            risk.slitherRan === false ? (
              <p className="contract-report-note">
                Every behaviour test passed, but the code was <strong>not security-scanned</strong>, so nothing can be
                said about what a scanner would find.
              </p>
            ) : (
              <p className="contract-report-note good">
                <Check size={15} aria-hidden /> Every behaviour test passed and the security scanner reported no issues.
                The risk level reflects only what the tests could not fully check, and that this is unaudited code.
              </p>
            )
          )}

          {setupBroken.length > 0 && (
            <Section title={`${setupBroken.length} test${setupBroken.length > 1 ? "s" : ""} broke in their own setup`} icon={<Wrench size={15} aria-hidden />}>
              <p className="contract-report-note muted">
                These failed while preparing, before they checked your contract. That is a problem with the generated
                test, not evidence of a bug, and it does not change the risk level — but that behaviour is unverified,
                so try it yourself in the simulation.
              </p>
              <ul className="contract-checks">
                {setupBroken.map((t) => <FailedCheck key={t.name} test={t} />)}
              </ul>
            </Section>
          )}

          {(risk.disclosures?.length ?? 0) > 0 && (
            <Section title="Behaviour to know before deploying" icon={<AlertTriangle size={15} aria-hidden />}>
              <ul className="contract-list">{risk.disclosures!.map((d) => <li key={d}>{d}</li>)}</ul>
            </Section>
          )}

          {(risk.weaklyTestedFunctions.length > 0 || risk.untestedRequirements.length > 0 || risk.notes.length > 0) && (
            <Section title="Gaps in the testing">
              <ul className="contract-list">
                {risk.weaklyTestedFunctions.length > 0 && (
                  <li>Only partly checked (removing a safety check went unnoticed): {risk.weaklyTestedFunctions.join(", ")}</li>
                )}
                {risk.untestedRequirements.length > 0 && (
                  <li>Requirements with no test yet: {risk.untestedRequirements.join(", ")}</li>
                )}
                {risk.notes.map((n) => <li key={n}>{n}</li>)}
              </ul>
            </Section>
          )}

          <p className="contract-report-note muted">
            This is unaudited, AI-generated code. The risk level is an estimate from automated checks, not an audit or
            a safety guarantee. You will be asked to approve or reject the deployment after the simulation.
          </p>
        </>
      )}

      {showCode && (
        <Modal title={`Contract code: ${contract.contractType}`} onClose={() => setShowCode(false)}>
          {sources.map(([file, source]) => (
            <div key={file} className="contract-source">
              <div className="row">
                <strong>{file}</strong>
                <button type="button" className="text-button" onClick={() => void navigator.clipboard?.writeText(source)}>Copy</button>
              </div>
              <pre style={{ maxHeight: "60vh", overflow: "auto", whiteSpace: "pre", fontSize: 12 }}><code>{source}</code></pre>
            </div>
          ))}
        </Modal>
      )}
    </div>
  );
}
