import { useState } from "react";
import { MAX_SOURCE_BYTES, postContract, type FailedCheck } from "./api";
import { FailedChecks } from "./FailedChecks";

interface PrepareResult {
  status: "ready" | "needs_args" | "compile_failed" | "invalid" | "blocked";
  artifactId?: string;
  contractName?: string;
  message?: string;
  failedChecks?: FailedCheck[];
  constructorInputs?: { name: string; type: string }[];
  warnings?: string[];
  analysis?: {
    compileErrors?: string[];
    risk?: { score: number; level: "low" | "medium" | "high" };
    standards?: string[];
    summary?: { overview: string; cautions: string[] };
  };
}

/**
 * Deploy your own contract: security checks + summary first, then (only on the user's click) the chat deploys it
 * through the usual simulation and approval. The code is never sent to the AI.
 */
export function ContractDeployer({ sessionId, onDeploy }: { sessionId: string; onDeploy: () => void }) {
  const [source, setSource] = useState("");
  const [contractName, setContractName] = useState("");
  const [args, setArgs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<PrepareResult>();
  const tooLarge = new TextEncoder().encode(source).length > MAX_SOURCE_BYTES;

  async function check() {
    setBusy(true);
    setError("");
    try {
      const body = {
        source, sessionId,
        ...(contractName.trim() ? { contractName: contractName.trim() } : {}),
        ...(result?.constructorInputs ? { constructorArgs: args } : {}),
      };
      const { ok, status, data } = await postContract<PrepareResult>("/contracts/deploy/prepare", body);
      if (!ok) {
        setError(data.message ?? `Check failed (${status}).`);
        return;
      }
      setResult(data);
      if (data.constructorInputs && data.constructorInputs.length !== args.length) {
        // Prefill owner-like address parameters with the user's wallet.
        setArgs(data.constructorInputs.map((p) => (p.type === "address" && /owner|admin/i.test(p.name) ? "me" : "")));
      }
    } catch {
      setError("Check failed. Is the API running?");
    } finally {
      setBusy(false);
    }
  }

  const risk = result?.analysis?.risk;
  return (
    <div className="contract-analyzer">
      <p className="muted">
        Step 1: we compile and security-check your code (never sent to the AI). Step 2: you review the summary. Step 3: on your
        click it is simulated and sent to Activity for your approval. Test networks only.
      </p>
      <textarea
        value={source}
        onChange={(e) => { setSource(e.target.value); setResult(undefined); setArgs([]); }}
        rows={12}
        spellCheck={false}
        placeholder={"// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n\ncontract MyContract { ... }"}
        style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }}
        aria-label="Solidity source code"
      />
      <input value={contractName} onChange={(e) => setContractName(e.target.value)} placeholder="Contract name (optional)" aria-label="Contract name (optional)" />
      {(result?.constructorInputs?.length ?? 0) > 0 && (
        <fieldset>
          <legend>Constructor values (use "me" for your wallet address; numbers in the smallest unit, e.g. wei)</legend>
          {result!.constructorInputs!.map((p, i) => (
            <label key={i} style={{ display: "block" }}>
              {p.name || `arg${i}`} <small>({p.type})</small>
              <input value={args[i] ?? ""} onChange={(e) => setArgs((a) => a.map((x, j) => (j === i ? e.target.value : x)))} style={{ width: "100%" }} />
            </label>
          ))}
        </fieldset>
      )}
      <button type="button" className="primary" disabled={busy || !source.trim() || tooLarge || !sessionId} onClick={() => void check()}>
        {busy ? "Compiling and scanning…" : result?.status === "needs_args" ? "Check with these values" : "Run security checks"}
      </button>
      {tooLarge && <p className="notice warn">The code is larger than 200 KB.</p>}
      {error && <p className="notice warn">{error}</p>}
      {result && result.status !== "ready" && result.status !== "needs_args" && (
        <div className="notice warn">
          <p>{result.message}</p>
          {result.analysis?.compileErrors && <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{result.analysis.compileErrors.join("\n\n")}</pre>}
        </div>
      )}
      {result?.status === "needs_args" && result.message && <p className="notice">{result.message}</p>}
      {result && (result.status === "ready" || result.status === "needs_args") && (
        <div style={{ overflowWrap: "anywhere" }}>
          <section className={risk?.level === "low" ? "notice" : "notice warn"} aria-label="Security summary">
            <p>
              <strong>{result.contractName}: risk score {risk?.score}/100 ({risk?.level})</strong> Your own code is unaudited; the
              score is an estimate from automated checks, not a safety guarantee.
            </p>
            {result.analysis?.summary?.overview && <p>{result.analysis.summary.overview}</p>}
            {(result.analysis?.summary?.cautions.length ?? 0) > 0 && <ul>{result.analysis!.summary!.cautions.map((c) => <li key={c}>{c}</li>)}</ul>}
            {result.warnings?.map((w) => <p key={w}><strong>Warning:</strong> {w}</p>)}
          </section>
          <FailedChecks checks={result.failedChecks ?? []} />
          {result.status === "ready" && (
            <button type="button" className="primary" onClick={() => onDeploy()}>
              {(result.failedChecks?.some((c) => c.impact === "High") ? "Deploy anyway" : "Deploy")} (simulate, then approve in Activity)
            </button>
          )}
        </div>
      )}
    </div>
  );
}
