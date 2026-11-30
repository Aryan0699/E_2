import { useRef, useState } from "react";
import { postContract, type FailedCheck } from "./api";
import { FailedChecks } from "./FailedChecks";
import { appConfig } from "../../config/env";
import { sessionStore } from "../auth/session";

/** POST /contracts/analyze: compile + security scan + ABI-only summary. The code itself never reaches an LLM. */
interface Finding {
  tool: "static" | "slither" | "bytecode";
  id: string;
  impact: "High" | "Medium" | "Info";
  detail: string;
}
interface FunctionSummary {
  signature: string;
  mutability: string;
  what: string;
  access: string;
  confidence: "high" | "medium" | "low";
  fallback?: boolean;
}
interface Analysis {
  status: "analyzed" | "compile_failed" | "invalid";
  message?: string;
  code?: string;
  contractName?: string;
  contracts?: string[];
  compileErrors?: string[];
  standards?: string[];
  facts?: string[];
  findings?: Finding[];
  scanner?: { slither: "ran" | "unavailable"; staticRules: "ran" | "unavailable" };
  risk?: { score: number; level: "low" | "medium" | "high" };
  summary?: {
    overview: string;
    functions: FunctionSummary[];
    events: { signature: string; meaning: string }[];
    cautions: string[];
    source: "llm" | "deterministic";
  };
}

const MAX_BYTES = 200 * 1024;

export function ContractAnalyzer() {
  const [source, setSource] = useState("");
  const [contractName, setContractName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Analysis>();
  const abort = useRef<AbortController | null>(null);
  const tooLarge = new TextEncoder().encode(source).length > MAX_BYTES;

  async function analyze() {
    setBusy(true);
    setError("");
    setResult(undefined);
    abort.current = new AbortController();
    try {
      const token = sessionStore.load()?.token;
      const response = await fetch(`${appConfig.apiUrl}/contracts/analyze`, {
        method: "POST",
        signal: abort.current.signal,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ source, ...(contractName.trim() ? { contractName: contractName.trim() } : {}) }),
      });
      const data = (await response.json().catch(() => ({}))) as Analysis;
      if (response.ok || response.status === 422) setResult(data);
      else setError(data.message ?? `Analysis failed (${response.status}).`);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError("Analysis failed. Is the API running?");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="contract-analyzer">
      <p className="muted">
        Your code is only compiled and security-scanned. It is <strong>never sent to the AI</strong>: the AI explains the
        contract from its compiled interface (ABI) alone, so the summary describes what the functions are, not hidden logic.
      </p>
      <label>
        Solidity source (imports limited to @openzeppelin/contracts and contracts-upgradeable 5.x)
        <textarea
          value={source}
          onChange={(e) => setSource(e.target.value)}
          rows={12}
          spellCheck={false}
          placeholder={"// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n\ncontract MyContract { ... }"}
          style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }}
          aria-label="Solidity source code"
        />
      </label>
      <div className="row">
        <input
          value={contractName}
          onChange={(e) => setContractName(e.target.value)}
          placeholder="Contract name (optional)"
          aria-label="Contract name (optional)"
        />
        <button type="button" className="primary" disabled={busy || !source.trim() || tooLarge} onClick={() => void analyze()}>
          {busy ? "Compiling and scanning…" : "Analyze"}
        </button>
        {busy && (
          <button type="button" className="text-button" onClick={() => abort.current?.abort()}>
            Cancel
          </button>
        )}
      </div>
      {tooLarge && <p className="notice warn">The code is larger than 200 KB.</p>}
      {error && <p className="notice warn">{error}</p>}
      {result && <AnalysisView result={result} />}
      {result?.status === "analyzed" && <IntentStep source={source} contractName={result.contractName} />}
    </div>
  );
}

interface IntentReport {
  status: "checked" | "compile_failed" | "invalid";
  verdict?: "matches" | "partially_matches" | "does_not_match" | "unclear";
  summary?: string;
  checks?: { expected: string; observed: string; result: "pass" | "fail" | "unclear"; whyItMatters: string }[];
  unexpected?: string[];
  failedChecks?: FailedCheck[];
  message?: string;
}

const VERDICT: Record<NonNullable<IntentReport["verdict"]>, string> = {
  matches: "Matches what you expect",
  partially_matches: "Partly matches what you expect",
  does_not_match: "Does NOT match what you expect",
  unclear: "Could not be confirmed from the contract's interface",
};

/** Step 2: the user says what the contract should do; the AI compares that with the ABI only (never the code). */
function IntentStep({ source, contractName }: { source: string; contractName?: string }) {
  const [expected, setExpected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState<IntentReport>();
  async function check() {
    setBusy(true);
    setError("");
    setReport(undefined);
    try {
      const { ok, status, data } = await postContract<IntentReport>("/contracts/analyze/intent", { source, expected, ...(contractName ? { contractName } : {}) });
      if (ok) setReport(data);
      else setError(data.message ?? `Intent check failed (${status}).`);
    } catch {
      setError("Intent check failed. Is the API running?");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel" aria-label="Intent check">
      <h3>What is this contract expected to do?</h3>
      <p className="muted">
        Describe the behaviour you expect (who can do what, where funds go, limits). The AI compares it with the contract's
        interface only; your code is still never sent to it.
      </p>
      <textarea
        value={expected}
        onChange={(e) => setExpected(e.target.value)}
        rows={4}
        maxLength={4000}
        placeholder="e.g. Only I can mint. Anyone can transfer. Nobody can pause or take tokens from holders."
        style={{ width: "100%" }}
        aria-label="Expected behaviour"
      />
      <button type="button" className="primary" disabled={busy || !expected.trim()} onClick={() => void check()}>
        {busy ? "Checking…" : "Check intent"}
      </button>
      {error && <p className="notice warn">{error}</p>}
      {report?.status === "checked" && (
        <div style={{ overflowWrap: "anywhere" }}>
          <p className={report.verdict === "matches" ? "notice" : "notice warn"}>
            <strong>{VERDICT[report.verdict ?? "unclear"]}.</strong> {report.summary}
          </p>
          {(report.checks?.length ?? 0) > 0 && (
            <ul>
              {report.checks!.map((c, i) => (
                <li key={i}>
                  <strong>{c.result === "pass" ? "✔ Pass" : c.result === "fail" ? "✖ Fail" : "? Unclear"}:</strong> {c.expected}
                  <br />
                  <em>Found:</em> {c.observed}
                  {c.result !== "pass" && c.whyItMatters && (<><br /><em>Why it matters:</em> {c.whyItMatters}</>)}
                </li>
              ))}
            </ul>
          )}
          {(report.unexpected?.length ?? 0) > 0 && (
            <>
              <p><strong>Things the contract can do that you did not mention</strong></p>
              <ul>{report.unexpected!.map((u) => <li key={u}>{u}</li>)}</ul>
            </>
          )}
          <FailedChecks checks={report.failedChecks ?? []} />
        </div>
      )}
      {report && report.status !== "checked" && <p className="notice warn">{report.message}</p>}
    </section>
  );
}

function AnalysisView({ result }: { result: Analysis }) {
  if (result.status === "compile_failed") {
    return (
      <section className="notice warn">
        <p><strong>Compilation failed.</strong> {result.message}</p>
        <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, maxHeight: "30vh", overflow: "auto" }}>{result.compileErrors?.join("\n\n")}</pre>
      </section>
    );
  }
  if (result.status !== "analyzed") return <p className="notice warn">{result.message ?? "The code could not be analyzed."}</p>;
  const findings = result.findings ?? [];
  const s = result.summary;
  return (
    <div style={{ overflowWrap: "anywhere" }}>
      <section className={result.risk?.level === "low" ? "notice" : "notice warn"} aria-label="Security report">
        <p>
          <strong>
            {result.contractName}: risk score {result.risk?.score}/100 ({result.risk?.level})
          </strong>{" "}
          Compiled successfully. The score is an estimate from automated scanners, not an audit.
        </p>
        <p>
          Slither: {result.scanner?.slither === "ran" ? "ran" : "unavailable (score raised)"} · Static rules:{" "}
          {result.scanner?.staticRules === "ran" ? "ran" : "unavailable"} · Bytecode scan: ran
        </p>
        {findings.length === 0 ? (
          <p>No High or Medium findings.</p>
        ) : (
          <ul>
            {findings.map((f, i) => (
              <li key={`${f.id}-${i}`}>
                [{f.impact}] <code>{f.id}</code> ({f.tool}) {f.detail}
              </li>
            ))}
          </ul>
        )}
        {(result.contracts?.length ?? 0) > 1 && <p>Other contracts in the file: {result.contracts!.filter((c) => c !== result.contractName).join(", ")}</p>}
      </section>
      {s && (
        <section className="panel">
          <h3>What this contract does (from its ABI)</h3>
          {s.source === "deterministic" && <p className="muted">The AI summary was unavailable; this is a rule-based description.</p>}
          <p>{s.overview}</p>
          {(result.standards?.length ?? 0) > 0 && <p><strong>Detected standards:</strong> {result.standards!.join(", ")}</p>}
          {(result.facts?.length ?? 0) > 0 && (
            <ul>{result.facts!.map((f) => <li key={f}>{f}</li>)}</ul>
          )}
          {s.cautions.length > 0 && (
            <>
              <p><strong>Cautions</strong></p>
              <ul>{s.cautions.map((c) => <li key={c}>{c}</li>)}</ul>
            </>
          )}
          <p><strong>Functions</strong> (access control is not visible in an ABI; "inferred" means guessed from the name)</p>
          <ul>
            {s.functions.map((f) => (
              <li key={f.signature}>
                <code>{f.signature}</code> <small>[{f.mutability}, confidence {f.confidence}{f.fallback ? ", rule-based" : ""}]</small>
                <br />
                {f.what} <em>Who: {f.access}.</em>
              </li>
            ))}
          </ul>
          {s.events.length > 0 && (
            <>
              <p><strong>Events</strong></p>
              <ul>{s.events.map((e) => <li key={e.signature}><code>{e.signature}</code> {e.meaning}</li>)}</ul>
            </>
          )}
        </section>
      )}
    </div>
  );
}
