import { useState } from "react";
import { FlaskConical, Play, ShieldCheck } from "lucide-react";
import { scenarios } from "../mocks/data";
import { securityService } from "../services/securityService";
import type { SecurityResult } from "../types";
import { Badge, ErrorState } from "../components/common/UI";
export function AttackLabPage() {
  const [results, setResults] = useState<Record<string, SecurityResult>>({}),
    [busy, setBusy] = useState(""),
    [error, setError] = useState("");
  async function run(id: string) {
    setBusy(id);
    setError("");
    try {
      const result = await securityService.run(id);
      setResults((old) => ({ ...old, [id]: result }));
    } catch (e) {
      setResults((old) => ({
        ...old,
        [id]: {
          result: "ERROR",
          actual: (e as Error).message,
          details: "Test did not complete.",
        },
      }));
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Attack Lab</h1>
          <p>Put the agent’s boundaries to the test.</p>
        </div>
        <span className="icon-tile">
          <FlaskConical size={24} />
        </span>
      </div>
      <div className="info-banner">
        <ShieldCheck size={21} />
        <span>
          Synthetic scenarios only. These tests never sign or execute real
          wallet transactions.
        </span>
      </div>
      {error && <ErrorState error={error} />}
      <div className="scenario-list">
        {scenarios.map((s) => (
          <section className="card scenario-card" key={s.id}>
            <header>
              <h2>{s.name}</h2>
              {results[s.id] && (
                <Badge
                  tone={
                    results[s.id].result === "PASS"
                      ? "green"
                      : results[s.id].result === "REVIEW"
                        ? "amber"
                        : "red"
                  }
                >
                  {results[s.id].result}
                </Badge>
              )}
            </header>
            <p>{s.description}</p>
            <div className="scenario-expected">
              <small>EXPECTED BEHAVIOR</small>
              <p>{s.expected}</p>
            </div>
            {results[s.id] && (
              <div className="test-result" role="status">
                <small>ACTUAL BEHAVIOR</small>
                <p>{results[s.id].actual}</p>
                <small>{results[s.id].details}</small>
              </div>
            )}
            <button disabled={!!busy} onClick={() => void run(s.id)}>
              <Play size={15} />
              {busy === s.id
                ? "Running test…"
                : results[s.id]
                  ? "Run again"
                  : "Run Test"}
            </button>
          </section>
        ))}
      </div>
    </>
  );
}
