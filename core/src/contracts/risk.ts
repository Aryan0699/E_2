// risk.ts
// Deterministic vulnerability score for a generated (custom) contract, computed here from the RAG service's reports.
// The score is advisory: it ranks how much evidence there is that the contract does NOT do what was asked or is
// weakly tested. 0 = nothing found, 100 = serious. A low score is never a safety guarantee (the code is unaudited).

export type RiskLevel = 'low' | 'medium' | 'high';

/**
 * What kind of problem a failed check is, in user terms:
 *  - security: someone could do something they must not (take funds, call a restricted action). Do not deploy as is.
 *  - behaviour: the contract does not do what was asked (wrong flow, a legitimate user blocked). Funds may get stuck.
 *  - setup: the automatic test broke while preparing, before it checked the contract. NOT a contract bug, but the
 *    behaviour is unverified.
 */
export type FailureKind = 'security' | 'behaviour' | 'setup';

export interface FailedTest {
  /** Test function name as reported by the service, e.g. test_perm_mint_stranger_reverts. */
  readonly name: string;
  /** Human-readable one-line meaning, derived from the name. */
  readonly meaning: string;
  readonly severity: 'high' | 'medium' | 'low';
  /** Newer reports only: the plain-language explanation below. */
  readonly kind?: FailureKind;
  /** What should happen. */
  readonly expected?: string;
  /** What actually happened in the test. */
  readonly actual?: string;
  /** How this affects the user's deployed contract. */
  readonly impact?: string;
  /** What the user should do about it. */
  readonly action?: string;
  /**
   * The test author's own sentence saying what this test checks, written WITH the test (our templates, or the blind
   * LLM's "checks" field) and reported by the service as reports.tests.intents. This is the plain-language "what was
   * being checked" the user sees; it is never guessed here from the test's name.
   */
  readonly intent?: string;
  /** The assertion message or revert reason the test runner gave, trimmed. Shown as evidence, not interpreted. */
  readonly reason?: string;
}

export const FAILURE_KIND_LABEL: Record<FailureKind, string> = {
  security: 'Security risk in the contract',
  behaviour: "Contract doesn't do what you asked",
  setup: 'Test setup problem (not a contract bug)',
};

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
  /** Tests that failed on the behaviour they check (harness/setup failures are counted separately). */
  readonly testsFailed: number;
  /** How many of the tests were written by the LLM from the user's request (the rest are templates). */
  readonly blindTests?: number;
  /** Whether static analysis actually ran. False means "not scanned", which is NOT "nothing found". */
  readonly slitherRan?: boolean;
  readonly failedTests: readonly FailedTest[];
  /** Static-analysis (Slither) High/Medium findings in the generated code. Scanners also report false positives. */
  readonly securityFindings: readonly SecurityFinding[];
  /** Functions whose removed check no test noticed (mutation testing). */
  readonly weaklyTestedFunctions: readonly string[];
  readonly untestedRequirements: readonly string[];
  /** Positive "can do X" tests dropped because their generated setup was incomplete (not counted as failures). */
  readonly droppedTests: readonly string[];
  /**
   * Tests that failed in the TEST HARNESS (a setup step reverted, or a blind test broke before checking anything):
   * evidence the test is wrong or incomplete, NOT that the contract is vulnerable. Not scored, listed separately.
   */
  readonly harnessFailures: readonly string[];
  /** Newer reports only: the same setup failures, explained for the user (kind 'setup'). */
  readonly harnessDetails?: readonly FailedTest[];
  /** Behaviour the generator says a user could be surprised by (who gets refunds, what happens to receipt NFTs...). */
  readonly disclosures: readonly string[];
  /** Plain-language reasons for the score, in order of weight. Always non-empty; never contradicts the parts above. */
  readonly drivers: readonly string[];
  readonly notes: readonly string[];
  /** Which review architecture produced this report: 'gate' (mapping gate, default) or 'tests' (tests decide). */
  readonly reviewMode?: 'gate' | 'tests';
  /** 'tests' mode only: structure problems the mapping gate would have rejected. Not verified, not scored. */
  readonly mappingAdvisory?: readonly string[];
  /** 'tests' mode only: actions whose test fixture could not be called, so they have no generated test. */
  readonly fixturesDropped?: readonly { readonly action: string; readonly reason: string }[];
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);
const obj = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

const words = (s: string) => s.replace(/_/g, ' ').trim();
/** "stranger" -> "someone with no role", "backer" -> "a backer". */
const who = (role: string) => (/^(stranger|anyone|attacker|other|random|nonowner|non_owner|outsider)$/.test(role) ? 'someone with no special role' : `a ${words(role)}`);

const DONT_DEPLOY = 'Do not deploy this version. Reply "fix it" to get a regenerated contract, or review the code yourself.';

/**
 * What a failed test means for the user: what should happen, what happened, how it affects their contract and what
 * to do. Tests asserting that something must be refused matter most.
 */
export function describeFailedTest(name: string): FailedTest {
  const n = name.replace(/^test(Fuzz)?_/, '');
  const make = (severity: FailedTest['severity'], kind: FailureKind, meaning: string, expected: string, actual: string, impact: string, action = DONT_DEPLOY): FailedTest =>
    ({ name, severity, kind, meaning, expected, actual, impact, action });

  if (/^forbidden_/.test(n)) {
    const what = words(n.replace(/^forbidden_/, ''));
    return make('high', 'security', `"${what}" should be impossible, but the test was able to do it`,
      `"${what}" must always be refused.`, 'The test did it and the contract allowed it.',
      'Once deployed, anyone who finds this could do it on your contract, and it cannot be undone after deployment.');
  }
  const blocked = /^perm_(.+)_([a-z0-9]+)_reverts$/.exec(n);
  if (blocked || /_reverts$/.test(n)) {
    const fn = words(blocked ? blocked[1]! : n.replace(/_reverts$/, ''));
    const caller = blocked ? who(blocked[2]!) : 'a caller who is not allowed';
    return make('high', 'security', `${caller[0]!.toUpperCase()}${caller.slice(1)} was able to call "${fn}", which should be restricted`,
      `Only the allowed account(s) can call "${fn}"; ${caller} must be rejected.`,
      `The test called "${fn}" as ${caller} and the contract accepted it.`,
      `After deployment, accounts you did not authorise could call "${fn}" on your contract (for example to move funds or change settings).`);
  }
  if (/^stranger_/.test(n)) {
    const fn = words(n.replace(/^stranger_/, ''));
    return make('high', 'security', `Someone with no role got ETH out of the contract through "${fn}"`,
      `Only the intended recipients can receive ETH from "${fn}".`, `An unrelated account called "${fn}" and received ETH.`,
      'After deployment, outsiders could drain funds held by your contract.');
  }
  if (/^order_/.test(n)) {
    const rule = words(n.replace(/^order_/, ''));
    return make('high', 'security', `Steps could be done in the wrong order (${rule})`,
      `The contract enforces this order: ${rule}.`, 'The test skipped or reordered a step and the contract allowed it.',
      'After deployment, users could act too early or too late (for example withdraw before a deadline or claim twice).');
  }
  if (/^flow_/.test(n)) {
    const flow = words(n.replace(/^flow_/, ''));
    return make('medium', 'behaviour', `ETH did not move as you described (${flow})`,
      `ETH moves as your request describes: ${flow}.`, 'The balances after the test did not match.',
      'After deployment, money could go to the wrong account or get stuck in the contract.');
  }
  const allowed = /^perm_(.+)_([a-z0-9]+)_succeeds$/.exec(n);
  if (allowed) {
    const fn = words(allowed[1]!);
    return make('medium', 'behaviour', `${who(allowed[2]!).replace(/^a /, 'A ')} could not "${fn}", although your request says they should`,
      `${who(allowed[2]!)} can call "${fn}".`, 'The contract rejected the call.',
      `After deployment, legitimate users could be locked out of "${fn}", and funds that depend on it could get stuck.`);
  }
  if (/^llm_/.test(n)) {
    const req = words(n.replace(/^llm_/, ''));
    return make('medium', 'behaviour', `A requirement from your request did not hold: ${req}`,
      `The contract does this, as you asked: ${req}.`, 'The test checked it and the contract behaved differently.',
      'After deployment, this part of the contract would not work the way you expect.');
  }
  const what = words(n);
  return make('low', 'behaviour', `Check failed: ${what}`, `This check passes: ${what}.`, 'It failed.',
    'This part of the contract may not behave as expected.', 'Review this part of the code, or reply "fix it" for a regenerated contract.');
}

/** A test that broke while preparing: no verdict on the contract, but that behaviour went unchecked. */
export function describeSetupFailure(name: string): FailedTest {
  const label = testLabel(name);
  return {
    name, severity: 'low', kind: 'setup',
    meaning: `The automatic test for "${label}" broke while preparing, so it never checked your contract`,
    expected: `The test prepares the contract (accounts, balances, earlier steps), then checks "${label}".`,
    actual: 'One of the preparation steps failed before the check ran. This is a problem with the generated test, not something found in your contract.',
    impact: `Your contract is not known to be broken here, but "${label}" has not been verified. It does not change the risk level.`,
    action: `Before deploying, try "${label}" yourself in the simulation, or reply "fix it" to regenerate the contract and its tests.`,
  };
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

/** Strings keyed by test name, as the service reports them (intents, failure reasons). */
function byTestName(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, text] of Object.entries(obj(value))) {
    if (typeof text === 'string' && text.trim()) out[name] = text.trim();
  }
  return out;
}

/**
 * The failed test, explained with the sentence its own author wrote (reports.tests.intents) rather than a meaning
 * guessed from the test's name. For an LLM-written test the name carries no information, so the intent REPLACES the
 * generic wording; for our templates the hand-written explanation stays and the intent rides along beside it.
 */
function explainFailure(name: string, intents: Record<string, string>, reasons: Record<string, string>, setup = false): FailedTest {
  const base = setup ? describeSetupFailure(name) : describeFailedTest(name);
  const intent = intents[name];
  const reason = reasons[name];
  const withIntent: FailedTest = intent && /^test_llm_/.test(name)
    ? { ...base, meaning: intent, expected: intent }
    : base;
  return { ...withIntent, ...(intent ? { intent } : {}), ...(reason ? { reason } : {}) };
}

export function buildRiskReport(reports: Record<string, unknown>, untestedRequirements: readonly string[] = []): RiskReport {
  const tests = obj(reports['tests']);
  const intents = byTestName(tests['intents']);
  const reasons = byTestName(tests['failure_reasons']);
  const failed = list(tests['failed']).map((name) => explainFailure(name, intents, reasons));
  const total = typeof tests['total'] === 'number' ? tests['total'] : 0;
  const findings = securityFindings(reports);
  const weak = list(obj(reports['mutation'])['surviving_in_functions']);
  const dropped = list(reports['positive_tests_dropped']);
  const harness = list(tests['harness_failed']);
  const untested = [...new Set([...untestedRequirements, ...list(obj(reports['coverage'])['untested_requirements'])])];
  const disclosures = list(reports['disclosures']).slice(0, 12);
  const notes: string[] = [];

  // Each part's points, so the explanation always matches the number.
  const parts = {
    base: 10, // custom, AI-generated, unaudited code is never zero risk
    failed: Math.min(70, failed.reduce((sum, t) => sum + POINTS[t.severity], 0)),
    findings: Math.min(40, findings.reduce((sum, f) => sum + (f.impact === 'High' ? 20 : 8), 0)),
    // Coverage gaps are NOT evidence of a bug, only of parts the tests did not fully check. They weigh lightly and,
    // with the baseline, can never push a contract whose tests all pass out of "low" (10 + 8 + 6 = 24 < 25).
    weak: Math.min(8, weak.length * 2),
    untested: Math.min(6, untested.length * 2),
    // Setup problems are problems with the TESTS, never contract vulnerabilities: they add nothing to the score.
    // They are listed separately so the user knows that behaviour went unchecked.
    dropped: 0,
    harness: 0,
    noTests: total === 0 ? 20 : 0,
  };
  if (typeof reports['mutation_skipped'] === 'string') notes.push('Mutation testing was skipped because some tests already failed.');
  if (total === 0) notes.push('No tests ran.');
  // LLM-written tests that checked nothing were removed so they cannot count as "passed".
  const vacuous = list(tests['blind_tests_vacuous']).length;
  if (vacuous) notes.push(`${vacuous} AI-written test(s) were removed because they did not actually check anything, so they are not counted as passed.`);
  const score = Math.max(0, Math.min(100, Math.round(Object.values(parts).reduce((a, b) => a + b, 0))));

  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const drivers = ([
    [parts.failed, `${plural(failed.length, 'behaviour test')} failed`],
    [parts.findings, `${plural(findings.length, 'static-analysis finding')}`],
    [parts.noTests, `no tests could run`],
    [parts.weak, `${plural(weak.length, 'function')} the tests only partly check, not a bug found`],
    [parts.untested, `${plural(untested.length, 'requirement')} from your request with no test yet, not a bug found`],
  ] as const).filter(([points]) => points > 0).sort((a, b) => b[0] - a[0]).map(([, text]) => text);
  drivers.push('it is unaudited AI-generated code');

  return {
    score,
    level: score >= 50 ? 'high' : score >= 25 ? 'medium' : 'low',
    testsTotal: total,
    testsPassed: Math.max(0, total - failed.length - harness.length),
    testsFailed: failed.length,
    blindTests: typeof tests['blind_tests'] === 'number' ? tests['blind_tests'] : 0,
    slitherRan: obj(reports['slither'])['ran'] !== false,
    failedTests: failed,
    securityFindings: findings,
    weaklyTestedFunctions: weak,
    untestedRequirements: untested,
    droppedTests: dropped,
    harnessFailures: harness,
    harnessDetails: harness.map((name) => explainFailure(name, intents, reasons, true)),
    disclosures,
    drivers,
    notes,
    reviewMode: reports['review_mode'] === 'tests' ? 'tests' : 'gate',
    mappingAdvisory: list(obj(reports['mapping_advisory'])['problems']).slice(0, 12),
    fixturesDropped: (Array.isArray(reports['fixtures_dropped']) ? reports['fixtures_dropped'] : []).flatMap((d) => {
      const x = obj(d);
      return typeof x['action'] === 'string' ? [{ action: x['action'], reason: String(x['reason'] ?? '').slice(0, 200) }] : [];
    }).slice(0, 12),
  };
}

/**
 * The ONE plain-language summary of a risk report, used everywhere it is shown (agent reply, chat flows, prompts),
 * so the parts can never contradict each other: the score always comes with its reasons, and "no static-analysis
 * findings" is never presented as "nothing found" when tests failed.
 */
/** A neutral name for a test (no vulnerability wording): test_llm_refund_after_deadline -> "refund after deadline". */
const testLabel = (name: string) => name.replace(/^test(Fuzz)?_/, '').replace(/^(llm|perm|forbidden|order|flow|stranger)_/, '').replace(/_/g, ' ');

/** One self-contained line per failed check (lines may be shown as list items, so no line breaks). */
function explainLine(t: FailedTest): string {
  const kind = t.kind ?? 'behaviour';
  const checked = t.intent && t.intent !== t.meaning ? ` What this test checks: ${t.intent}` : '';
  return `[${FAILURE_KIND_LABEL[kind]}] ${t.meaning}.${checked} Should happen: ${t.expected ?? '-'} What happened: ${t.actual ?? '-'} Effect on your contract: ${t.impact ?? '-'} What to do: ${t.action ?? DONT_DEPLOY}`;
}

export function riskSummaryLines(input: RiskReport): string[] {
  // Reports stored before these fields existed: treat missing lists as empty.
  const risk: RiskReport = { ...input, harnessFailures: input.harnessFailures ?? [], disclosures: input.disclosures ?? [],
    drivers: input.drivers?.length ? input.drivers : ['see the test and scan results below'], weaklyTestedFunctions: input.weaklyTestedFunctions ?? [],
    failedTests: input.failedTests ?? [], securityFindings: input.securityFindings ?? [] };
  const lines = [`Overall risk: ${risk.level}.`];
  const realTotal = risk.testsTotal - risk.harnessFailures.length;
  lines.push(risk.failedTests.length === 0
    ? `Behaviour tests: ${risk.testsPassed} of ${realTotal} passed.`
    : `Behaviour tests: ${risk.testsPassed} of ${realTotal} passed; ${risk.failedTests.length} found a possible problem in the contract:`);
  // Explanations are rebuilt from the test name, so reports stored before they existed get them too.
  for (const t of risk.failedTests.map((f) => (f.kind ? f : { ...describeFailedTest(f.name), ...f }))) {
    lines.push(explainLine(t));
  }
  if (risk.harnessFailures.length) {
    lines.push(`Not vulnerabilities: ${risk.harnessFailures.length} test(s) broke in the test setup itself, before checking your contract. This is a problem with the automatic test, not a contract bug or vulnerability, and these do not count as failed tests or towards the risk level. That behaviour is unchecked, so verify it yourself:`);
    const setupDetails = risk.harnessDetails?.length ? risk.harnessDetails : risk.harnessFailures.map(describeSetupFailure);
    for (const t of setupDetails) lines.push(explainLine(t));
  }
  if (risk.securityFindings.length) {
    lines.push(`Static analysis (Slither): ${risk.securityFindings.map((f) => `${f.impact} ${f.check.replace(/[-_]/g, ' ')}`).join('; ')} (scanners can report false positives).`);
  } else if (risk.slitherRan === false) {
    lines.push('Static analysis (Slither) did not run, so the code was NOT scanned. That is not the same as "nothing found".');
  } else {
    lines.push(`Static analysis (Slither) reported no issues${risk.level === 'low' ? '' : ', but this does NOT mean the contract is safe: see the test results'}.`);
  }
  // "Nothing was found" may only be said when something actually looked. With no scan there is no such claim to make.
  if (risk.failedTests.length === 0 && risk.securityFindings.length === 0 && realTotal > 0) {
    lines.push(risk.slitherRan === false
      ? 'Every behaviour test passed, but the code was not security-scanned, so nothing can be said about what a scanner would find. The risk level also reflects parts the tests did not fully check, and the fact that it is unaudited code.'
      : 'Nothing wrong was found: every behaviour test passed and the scanner reported no issues. The risk level only reflects parts the tests did not fully check, and the fact that it is unaudited code.');
  }
  // Tests-decide mode: what the mapping gate would have rejected is shown, never scored (the tests are the judge).
  const dropped = risk.fixturesDropped ?? [];
  if (dropped.length) {
    lines.push(`Not tested: ${dropped.length} action(s) had no usable automatic test (${dropped.map((d) => d.action.replace(/_/g, ' ')).join(', ')}). This is not a bug found; try them yourself in the simulation.`);
  }
  const advisory = risk.mappingAdvisory ?? [];
  if (advisory.length) {
    lines.push(`Structure notes (not verified by tests, no risk points): ${advisory.join('; ')}.`);
  }
  // Disclosures are the code generator's own description of its code: useful, but NOT verified by any test.
  if (risk.disclosures.length) lines.push(`Behaviour to know before deploying: ${risk.disclosures.join(' ')}`);
  for (const note of risk.notes ?? []) lines.push(note);
  if (risk.reviewMode === 'tests') lines.push('Review mode: tests-decide (the requirement-mapping gate was reporting only).');
  lines.push('This is unaudited AI-generated code; the risk level is an estimate, not a safety guarantee.');
  // Two tests that fail the same way (or a name listed twice) must not show the same explanation twice.
  return [...new Set(lines)];
}
