// risk.ts
// Deterministic vulnerability score for a generated (custom) contract, computed here from the RAG service's reports.
// The score is advisory: it ranks how much evidence there is that the contract does NOT do what was asked or is
// weakly tested. 0 = nothing found, 100 = serious. A low score is never a safety guarantee (the code is unaudited).

export type RiskLevel = 'low' | 'medium' | 'high';

export interface FailedTest {
  /** Test function name as reported by the service, e.g. test_perm_mint_stranger_reverts. */
  readonly name: string;
  /** Human-readable meaning, derived from the name. */
  readonly meaning: string;
  readonly severity: 'high' | 'medium' | 'low';
}

export interface SecurityFinding {
  readonly impact: 'High' | 'Medium';
  readonly check: string;
  /** Scanner text with temp-file paths removed. */
  readonly description: string;
}

export interface RiskReport {
  /** 0 (nothing found) .. 100 (serious). */
  readonly score: number;
  readonly level: RiskLevel;
  readonly testsTotal: number;
  readonly testsPassed: number;
  readonly failedTests: readonly FailedTest[];
  /** Static-analysis (Slither) High/Medium findings in the generated code. Scanners also report false positives. */
  readonly securityFindings: readonly SecurityFinding[];
  /** Functions whose removed check no test noticed (mutation testing). */
  readonly weaklyTestedFunctions: readonly string[];
  readonly untestedRequirements: readonly string[];
  /** Positive "can do X" tests dropped because their generated setup was incomplete (not counted as failures). */
  readonly droppedTests: readonly string[];
  readonly notes: readonly string[];
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);
const obj = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** What a failed test means, and how bad it is. Tests asserting that something must be refused matter most. */
export function describeFailedTest(name: string): FailedTest {
  const n = name.replace(/^test(Fuzz)?_/, '');
  if (/^forbidden_/.test(n)) return { name, severity: 'high', meaning: `A forbidden action was possible (${n.replace(/^forbidden_/, '').replace(/_/g, ' ')})` };
  if (/_reverts$/.test(n)) return { name, severity: 'high', meaning: `A restricted action did not revert for the wrong caller (${n.replace(/^perm_/, '').replace(/_reverts$/, '').replace(/_/g, ' ')})` };
  if (/^stranger_/.test(n)) return { name, severity: 'high', meaning: `An unauthorised caller gained ETH through ${n.replace(/^stranger_/, '')}` };
  if (/^order_/.test(n)) return { name, severity: 'high', meaning: `An ordering rule was not enforced (${n.replace(/^order_/, '').replace(/_/g, ' ')})` };
  if (/^flow_/.test(n)) return { name, severity: 'medium', meaning: `ETH did not move as the request described (${n.replace(/^flow_/, '').replace(/_/g, ' ')})` };
  const allowed = /^perm_(.+)_([a-z0-9]+)_succeeds$/.exec(n);
  if (allowed) return { name, severity: 'medium', meaning: `The "${allowed[2]}" role could not do "${allowed[1]}" as the request describes` };
  if (/^llm_/.test(n)) return { name, severity: 'medium', meaning: `Intent check failed: ${n.replace(/^llm_/, '').replace(/_/g, ' ')}` };
  return { name, severity: 'low', meaning: n.replace(/_/g, ' ') };
}

function securityFindings(reports: Record<string, unknown>): SecurityFinding[] {
  const raw = obj(reports['slither'])['findings'];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((f) => {
    const x = obj(f);
    if ((x['impact'] !== 'High' && x['impact'] !== 'Medium') || typeof x['check'] !== 'string') return [];
    const description = String(x['description'] ?? '').replace(/\(?[^()\s]*Contract\.sol#[\d-]+\)?/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
    return [{ impact: x['impact'] as 'High' | 'Medium', check: x['check'], description }];
  });
}

const POINTS = { high: 25, medium: 15, low: 8 } as const;

export function buildRiskReport(reports: Record<string, unknown>, untestedRequirements: readonly string[] = []): RiskReport {
  const tests = obj(reports['tests']);
  const failed = list(tests['failed']).map(describeFailedTest);
  const total = typeof tests['total'] === 'number' ? tests['total'] : 0;
  const findings = securityFindings(reports);
  const weak = list(obj(reports['mutation'])['surviving_in_functions']);
  const dropped = list(reports['positive_tests_dropped']);
  const untested = [...new Set([...untestedRequirements, ...list(obj(reports['coverage'])['untested_requirements'])])];
  const notes: string[] = [];

  let score = 10; // custom, AI-generated, unaudited code is never zero risk
  score += Math.min(70, failed.reduce((sum, t) => sum + POINTS[t.severity], 0));
  score += Math.min(40, findings.reduce((sum, f) => sum + (f.impact === 'High' ? 20 : 8), 0));
  score += Math.min(15, weak.length * 5);
  score += Math.min(10, untested.length * 4);
  score += Math.min(6, dropped.length * 2);
  if (typeof reports['mutation_skipped'] === 'string') notes.push('Mutation testing was skipped because some tests already failed.');
  if (total === 0) {
    score += 20;
    notes.push('No tests ran.');
  }
  score = Math.max(0, Math.min(100, Math.round(score)));
  return {
    score,
    level: score >= 50 ? 'high' : score >= 25 ? 'medium' : 'low',
    testsTotal: total,
    testsPassed: Math.max(0, total - failed.length),
    failedTests: failed,
    securityFindings: findings,
    weaklyTestedFunctions: weak,
    untestedRequirements: untested,
    droppedTests: dropped,
    notes,
  };
}
