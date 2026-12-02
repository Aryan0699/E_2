import { useState } from "react";
import { FileCode, FileCode2 } from "lucide-react";
import { Loading, Modal } from "../../components/common/UI";
import { ApiError, request } from "../../services/apiClient";
import type { ContractAction } from "./ContractModeHome";

// Smart Contract Mode (opt-in). Everything contract-specific in the chat UI lives here so ChatPage only mounts it.

/** GET /contracts/latest: a generated contract's stored source files (contract_artifacts.sources_json). */
interface ContractSource {
  readonly id: string;
  readonly contractType: string;
  readonly origin: "openzeppelin" | "rag" | "user";
  readonly chainId: number;
  readonly createdAt: number;
  readonly sources: Record<string, string>;
  /** Custom contracts only: vulnerability score and the automated tests that failed. */
  readonly risk: null | {
    readonly score: number;
    readonly level: "low" | "medium" | "high";
    readonly testsTotal: number;
    readonly testsPassed: number;
    readonly failedTests: readonly ExplainedTest[];
    readonly securityFindings: readonly { impact: "High" | "Medium"; check: string; description: string }[];
    readonly weaklyTestedFunctions: readonly string[];
    readonly untestedRequirements: readonly string[];
    readonly notes: readonly string[];
    /** Newer reports only: reasons for the score, setup-broken tests, behaviour disclosures. */
    readonly drivers?: readonly string[];
    readonly harnessFailures?: readonly string[];
    /** Newer reports only: setup failures, explained. */
    readonly harnessDetails?: readonly ExplainedTest[];
    readonly disclosures?: readonly string[];
  };
  /** The report exactly as the chat shows it (newer servers only). */
  readonly riskSummary?: readonly string[] | null;
}
/** One report line; "[Kind] ..." and "Should happen:" style labels are shown in bold. */
function ReportLine({ line }: { line: string }) {
  const parts = line.split(/(\[[^\]]+\]|Should happen:|What happened:|Effect on your contract:|What to do:)/);
  return <>{parts.map((p, i) => (i % 2 === 1 ? <strong key={i}>{p.replace(/^\[|\]$/g, "")}{p.startsWith("[") ? ":" : ""}</strong> : p))}</>;
}
/** A failed check, explained for the user (the explanation fields exist on newer reports only). */
interface ExplainedTest {
  readonly name: string;
  readonly meaning: string;
  readonly severity: "high" | "medium" | "low";
  readonly kind?: "security" | "behaviour" | "setup";
  readonly expected?: string;
  readonly actual?: string;
  readonly impact?: string;
  readonly action?: string;
}
const KIND_LABEL = { security: "Security risk in the contract", behaviour: "Contract doesn't do what you asked", setup: "Test setup problem (not a contract bug)" } as const;
function ExplainedTestItem({ t }: { t: ExplainedTest }) {
  return (
    <li>
      <strong>{t.kind ? KIND_LABEL[t.kind] : `[${t.severity}]`}:</strong> {t.meaning}
      {t.expected && (
        <ul>
          <li><strong>What should happen:</strong> {t.expected}</li>
          {t.actual && <li><strong>What happened:</strong> {t.actual}</li>}
          {t.impact && <li><strong>Effect on your contract:</strong> {t.impact}</li>}
          {t.action && <li><strong>What to do:</strong> {t.action}</li>}
        </ul>
      )}
      {" "}<small><code>{t.name}</code></small>
    </li>
  );

}

/** Same test as the server: pasted Solidity goes in a separate field and is never shown to the assistant. */
const SOLIDITY = /pragma\s+solidity|(contract|library|interface|abstract\s+contract)\s+[A-Za-z_]\w*[^{;]*\{/;
export const looksLikeSolidity = (t: string) => SOLIDITY.test(t) && /function|constructor|mapping|pragma/.test(t);
export const CODE_BUBBLE = "📄 Contract code submitted (kept private: it is never sent to the AI).";
export const CODE_WIRE_TEXT = "(contract code)";
const ACTION_LABEL: Record<ContractAction, string> = { generate: "Generate", analyze: "Analyze", deploy: "Deploy" };
export const CONTRACT_PLACEHOLDER: Record<ContractAction, string> = {
  generate: "Describe the smart contract you want…",
  analyze: "Paste Solidity code to analyze, ask about the results, or say \"fix it\"…",
  deploy: "Paste your Solidity code to deploy, or answer the question above…",
};

const CONTRACT_MODE_KEY = "chat.smartContractMode";
function loadContractMode(): boolean {
  try { return localStorage.getItem(CONTRACT_MODE_KEY) === "on"; } catch { return false; }
}

/** Off by default and remembered per browser; contract tools exist on the server only while it is on. */
export function useContractMode() {
  const [contractMode, setMode] = useState<boolean>(loadContractMode);
  const [contractAction, setContractAction] = useState<ContractAction>("generate");
  function toggleContractMode() {
    setMode((on) => {
      const next = !on;
      try { localStorage.setItem(CONTRACT_MODE_KEY, next ? "on" : "off"); } catch { /* per-viewer convenience only */ }
      return next;
    });
  }
  /** What to send with a message: pasted Solidity travels as `code`, never inside the text. */
  function contractOptions(text: string) {
    if (!contractMode && !looksLikeSolidity(text)) return undefined;
    const isCode = looksLikeSolidity(text);
    const action: ContractAction = isCode && contractAction === "generate" ? "analyze" : contractAction;
    if (contractMode && action !== contractAction) setContractAction(action);
    return { mode: contractMode, action, ...(isCode ? { code: text } : {}) };
  }
  return { contractMode, contractAction, setContractAction, toggleContractMode, contractOptions };
}

export function ContractModeToggle({ on, onToggle, onShowCode, canShowCode }: { on: boolean; onToggle: () => void; onShowCode: () => void; canShowCode: boolean }) {
  return (
    <>
      <button
        type="button"
        className={`icon-button contract-mode-toggle${on ? " active" : ""}`}
        aria-pressed={on}
        aria-label="Smart Contract Mode"
        title={on ? "Smart Contract Mode is on (click to turn off)" : "Turn on Smart Contract Mode to create and deploy smart contracts"}
        onClick={onToggle}
        style={on ? { width: "auto", padding: "0 10px", gap: 6, display: "inline-flex", alignItems: "center", background: "var(--accent-soft, #e6ecff)", color: "var(--accent, #3d5afe)" } : { width: "auto", padding: "0 10px", gap: 6, display: "inline-flex", alignItems: "center" }}
      >
        <FileCode2 size={18} />
        <span style={{ fontSize: 13 }}>Smart Contract Mode: {on ? "On" : "Off"}</span>
      </button>
      {on && (
        <button className="icon-button" aria-label="Show code" title="Show code: the smart contract generated in this chat, with its test results" disabled={!canShowCode} onClick={onShowCode}>
          <FileCode size={20} />
        </button>
      )}
    </>
  );
}

export function ContractActionPicker({ action, onPick, disabled }: { action: ContractAction; onPick: (a: ContractAction) => void; disabled: boolean }) {
  return (
    <div role="radiogroup" aria-label="Smart contract action" style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
      {(["generate", "analyze", "deploy"] as const).map((a) => (
        <button key={a} type="button" role="radio" aria-checked={action === a} className={action === a ? "primary" : "text-button"} onClick={() => onPick(a)} disabled={disabled}>
          {ACTION_LABEL[a]}
        </button>
      ))}
    </div>
  );
}

/** The "Show code" modal: loads the latest contract generated in this chat when opened. */
export function useContractCode(chatId: string | undefined) {
  const [contract, setContract] = useState<{ loading?: boolean; error?: string; data?: ContractSource } | null>(null);
  async function showContract() {
    if (!chatId) return;
    setContract({ loading: true });
    try {
      const data = await request<ContractSource>(`/contracts/latest?sessionId=${encodeURIComponent(chatId)}`);
      setContract({ data });
    } catch (e) {
      setContract({ error: e instanceof ApiError && e.status === 404 ? "No smart contract has been generated in this chat yet." : (e as Error).message });
    }
  }
  return { contract, showContract, closeContract: () => setContract(null) };
}

export function ContractCodeModal({ contract, onClose }: { contract: ReturnType<typeof useContractCode>["contract"]; onClose: () => void }) {
  if (!contract) return null;
  return (
       <Modal title={contract.data ? `Contract code: ${contract.data.contractType} (${contract.data.origin})` : "Contract code"} onClose={() => onClose()}>
         {contract.loading && <Loading />}
         {contract.error && <p className="warn">{contract.error}</p>}
         {contract.data?.risk && contract.data.riskSummary?.length ? (
           // Exactly the report the chat shows after the simulation (same server function), line for line.
           <section className={contract.data.risk.level === "low" ? "notice" : "warn"} aria-label="Test and security report">
             <ul>{contract.data.riskSummary.map((line) => <li key={line}><ReportLine line={line} /></li>)}</ul>
           </section>
         ) : contract.data?.risk && (
           <section className={contract.data.risk.level === "low" ? "notice" : "warn"} aria-label="Vulnerability report">
             <p>
               <strong>Overall risk: {contract.data.risk.level}</strong>
               {" "}This is custom, unaudited, AI-generated code. This is an estimate, not a safety guarantee.
             </p>
             {(contract.data.risk.drivers?.length ?? 0) > 0 && (
               <p><strong>Why:</strong> {contract.data.risk.drivers!.join("; ")}.</p>
             )}
             <p>
               {contract.data.risk.testsPassed} of {contract.data.risk.testsTotal - (contract.data.risk.harnessFailures?.length ?? 0)} behaviour tests passed.
               {contract.data.risk.securityFindings.length === 0 &&
                 (contract.data.risk.level === "low"
                   ? " Static analysis (Slither) reported no issues."
                   : " Static analysis (Slither) reported no issues, but that does not make it safe: the risk level comes from the reasons above.")}
             </p>
             {(contract.data.risk.harnessFailures?.length ?? 0) > 0 && (
               <>
                 <p>
                   <strong>Tests that broke in their own setup</strong>: the automatic test failed while preparing, before it checked
                   your contract. This is not evidence of a contract bug and does not change the risk level, but that behaviour is
                   unverified, so try it yourself in the simulation before deploying.
                 </p>
                 {contract.data.risk.harnessDetails?.length
                   ? <ul>{contract.data.risk.harnessDetails.map((t) => <ExplainedTestItem key={t.name} t={t} />)}</ul>
                   : <p>{contract.data.risk.harnessFailures!.join(", ")}</p>}
               </>
             )}
             {(contract.data.risk.disclosures?.length ?? 0) > 0 && (
               <>
                 <p><strong>Behaviour to know before deploying</strong></p>
                 <ul>{contract.data.risk.disclosures!.map((d) => <li key={d}>{d}</li>)}</ul>
               </>
             )}
             {contract.data.risk.failedTests.length > 0 && (
               <>
                 <p><strong>Failed behaviour tests</strong> (possible problems in the contract itself)</p>
                 <ul>
                   {contract.data.risk.failedTests.map((t) => <ExplainedTestItem key={t.name} t={t} />)}
                 </ul>
               </>
             )}
             {contract.data.risk.securityFindings.length > 0 && (
               <>
                 <p><strong>Security scan findings</strong> (automated scanners can report false positives)</p>
                 <ul>
                   {contract.data.risk.securityFindings.map((f, i) => (
                     <li key={`${f.check}-${i}`}>[{f.impact}] <code>{f.check}</code> {f.description}</li>
                   ))}
                 </ul>
               </>
             )}
             {contract.data.risk.weaklyTestedFunctions.length > 0 && (
               <p>Weakly tested (removing a check went unnoticed): {contract.data.risk.weaklyTestedFunctions.join(", ")}</p>
             )}
             {contract.data.risk.untestedRequirements.length > 0 && (
               <p>Requirements without a test: {contract.data.risk.untestedRequirements.join(", ")}</p>
             )}
             {contract.data.risk.notes.map((n) => <p key={n}>{n}</p>)}
             <p>You will be asked to approve or reject the deployment after the simulation.</p>
           </section>
         )}
         {contract.data &&
           Object.entries(contract.data.sources).map(([file, source]) => (
             <div key={file} className="contract-source">
               <div className="row">
                 <strong>{file}</strong>
                 <button type="button" className="text-button" onClick={() => void navigator.clipboard?.writeText(source)}>Copy</button>
               </div>
               <pre style={{ maxHeight: "60vh", overflow: "auto", whiteSpace: "pre", fontSize: 12 }}><code>{source}</code></pre>
             </div>
           ))}
       </Modal>
  );
}
