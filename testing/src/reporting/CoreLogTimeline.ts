import { readFileSync } from "node:fs";

/**
 * Reads one test case's core log and rebuilds what happened inside E_2 for each chat turn:
 * firewall stages and verdict, the agent's tool calls, the orchestrator's simulation stages,
 * the intent reviewer's decision and the final run result.
 *
 * The core log is written by E_2 (pino-pretty for structured services, single-line
 * "[minimal-wallet turn=...] event | k=v" for the agent). Parsing is best effort: unknown
 * lines are ignored, so a format change only removes detail from the report.
 */

export interface FirewallInfo {
  source?: string | undefined;
  stages: { stage: string; detail: string }[];
  verdict?: string | undefined;
  reasonCode?: string | undefined;
  blockingStage?: string | null | undefined;
  injectionScore?: number | undefined;
  risk?: string | undefined;
  flags?: string[] | undefined;
  entityCounts?: Record<string, number> | undefined;
  placeholders: { placeholder: string; tag: string }[];
  /** Firewall output requiresReview (SUSPICIOUS: the user is warned, the prompt still goes on). */
  requiresReview?: boolean | undefined;
  /** Seed-word review asked for this prompt, and what the user (in tests: the framework) answered. */
  seedReview?: { seedWordCount?: number | undefined; decision?: string | undefined } | undefined;
}

export interface AgentToolEvent {
  tool: string;
  args?: string | undefined;
  status: "started" | "ok" | "failed";
  hostStatus?: string | undefined;
  code?: string | undefined;
  ms?: number | undefined;
}

export interface OrchestratorStage {
  stage: string;
  stepIndex?: number | undefined;
  decision?: string | undefined;
  reasonCode?: string | undefined;
}

export interface OrchestratorRun {
  stages: OrchestratorStage[];
  status?: string | undefined;
  failedStage?: string | undefined;
  steps: { stepIndex: number; kind?: string | undefined; status?: string | undefined; reasonCode?: string | null | undefined }[];
  droppedSteps: { stepIndex: number; reasonCode?: string | undefined }[];
  notices: string[];
}

export interface ReviewInfo {
  decision?: string | undefined;
  mode?: string | undefined;
  findings: string[];
  warnings: string[];
}

export interface TurnTimeline {
  turnId: string;
  firewall?: FirewallInfo | undefined;
  historyLength?: number | undefined;
  tools: AgentToolEvent[];
  orchestrator: OrchestratorRun[];
  reviews: ReviewInfo[];
  budget?: string | undefined;
  modelError?: string | undefined;
  modelEnd?: { status?: string | undefined; toolCalls?: number | undefined; requests?: number | undefined; inTokens?: number | undefined; outTokens?: number | undefined; totalTokens?: number | undefined} | undefined;
  runStatus?: string | undefined;
  questionSaved: boolean;
}

interface LogEvent {
  at: number;
  message: string;
  fields: Record<string, unknown>;
}

const PREFIX = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) \[[^\]]+\](?: \[stderr\])? ?(.*)$/;
const PRETTY_HEADER = /^\[[\d:.]+\] (INFO|WARN|ERROR|DEBUG): (.*)$/;
const AGENT_LINE = /^\[[\d:.]+\] \[minimal-wallet turn=([0-9a-f]+)\] ([a-z._]+)(?: \| (.*))?$/;

/** Reads the core log and returns the turns that started inside [from, to] (epoch ms). */
export function readTurnTimelines(coreLogPath: string, from: number, to: number): TurnTimeline[] {
  let text: string;
  try {
    text = readFileSync(coreLogPath, "utf8");
  } catch {
    return [];
  }
  const lines = text.split(/\r?\n/).map((line) => {
    const match = PREFIX.exec(line);
    return match ? { at: Date.parse(match[1]!), body: match[2]! } : undefined;
  });

  const pretty: LogEvent[] = [];
  const turns = new Map<string, TurnTimeline & { startedAt: number }>();
  const order: string[] = [];
  const turnFor = (id: string, at: number) => {
    let turn = turns.get(id);
    if (!turn) {
      turn = { turnId: id, startedAt: at, tools: [], orchestrator: [], reviews: [], questionSaved: false };
      turns.set(id, turn);
      order.push(id);
    }
    return turn;
  };
  const reviewOutputs: { at: number; review: ReviewInfo }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const agent = AGENT_LINE.exec(line.body);
    if (agent) {
      handleAgentLine(turnFor(agent[1]!, line.at), agent[2]!, agent[3] ?? "");
      continue;
    }
    const header = PRETTY_HEADER.exec(line.body);
    if (header) {
      const fieldLines: string[] = [];
      while (i + 1 < lines.length && lines[i + 1] && /^\s{4}/.test(lines[i + 1]!.body)) {
        fieldLines.push(lines[++i]!.body);
      }
      pretty.push({ at: line.at, message: header[2]!, fields: parseFields(fieldLines) });
      continue;
    }
    if (line.body.startsWith("Intent reviewer result:")) {
      // util.inspect dump; the JSON decision sits on an `output: '...'` line.
      for (let j = i + 1; j < Math.min(lines.length, i + 400); j++) {
        const candidate = lines[j]?.body ?? "";
        const out = /^\s+output: '(\{.*\})',?$/.exec(candidate);
        if (out) {
          const review = parseReview(out[1]!.replace(/\\'/g, "'"));
          if (review) reviewOutputs.push({ at: line.at, review });
          break;
        }
        if (/^\s+output: '/.test(candidate)) {
          // Multi-line string concatenation: 'part' +\n 'part'
          let joined = candidate.replace(/^\s+output: '/, "");
          for (let k = j + 1; k < Math.min(lines.length, j + 50) && !/'\s*,?$/.test(joined); k++) {
            joined = joined.replace(/'\s*\+$/, "") + (lines[k]?.body ?? "").trim().replace(/^'/, "");
          }
          const review = parseReview(joined.replace(/',?$/, "").replace(/\\'/g, "'"));
          if (review) reviewOutputs.push({ at: line.at, review });
          break;
        }
      }
    }
  }

  // Attach structured events to the turn that was active at that time.
  const sorted = order.map((id) => turns.get(id)!).sort((a, b) => a.startedAt - b.startedAt);
  const turnAt = (at: number) => {
    let found: (typeof sorted)[number] | undefined;
    for (const turn of sorted) if (turn.startedAt <= at + 2000) found = turn;
    return found;
  };
  const nextTurnAfter = (at: number) => sorted.find((turn) => turn.startedAt >= at);

  let currentRun: OrchestratorRun | undefined;
  let firewallDraft: FirewallInfo | undefined;
  let lastUserFirewall: FirewallInfo | undefined;
  for (const event of pretty) {
    const f = event.fields;
    switch (event.message) {
      case "firewall run started":
        firewallDraft = { source: str(f.source), stages: [], placeholders: [] };
        break;
      case "stage completed": {
        if (!firewallDraft || typeof f.stage !== "string") break;
        firewallDraft.stages.push({ stage: f.stage, detail: firewallStageDetail(f) });
        break;
      }
      case "firewall run allowed":
      case "firewall run blocked":
      case "firewall run passed with review required":
      case "firewall run completed": {
        const output = (f.firewallOutput ?? {}) as Record<string, unknown>;
        const draft = firewallDraft ?? { stages: [], placeholders: [] };
        draft.source = str(output.source) ?? draft.source;
        draft.verdict = str(output.verdict) ?? draft.verdict;
        draft.requiresReview = output.requiresReview === true;
        draft.reasonCode = str(output.reasonCode);
        draft.blockingStage = (output.blockingStage as string | null | undefined) ?? null;
        draft.injectionScore = num(output.injectionScore);
        draft.risk = str(output.risk);
        draft.flags = Array.isArray(output.flags) ? output.flags.map(String) : [];
        draft.placeholders = Array.isArray(output.placeholders)
          ? (output.placeholders as { placeholder?: string; tag?: string }[]).map((p) => ({ placeholder: p.placeholder ?? "?", tag: p.tag ?? "?" }))
          : [];
        attachFirewall(draft, event.at);
        firewallDraft = undefined;
        break;
      }
      case "firewall decision": {
        if (firewallDraft) {
          firewallDraft.verdict = str(f.verdict);
          firewallDraft.reasonCode = str(f.reason_code);
          firewallDraft.injectionScore = num(f.injection_score);
          if (f.entity_counts && typeof f.entity_counts === "object") firewallDraft.entityCounts = f.entity_counts as Record<string, number>;
        }
        break;
      }
      case "seed word review decision": {
        // Logged by chat after the user (in tests: the framework, always Yes) answered the seed-word question.
        if (lastUserFirewall) lastUserFirewall.seedReview = { seedWordCount: num(f.seedWordCount), decision: str(f.decision) };
        break;
      }
      case "firewall verdict": {
        // Emitted by chat for every user turn; finalise a draft that had no "run allowed/blocked" line.
        if (firewallDraft) {
          firewallDraft.verdict = str(f.verdict) ?? firewallDraft.verdict;
          firewallDraft.reasonCode = str(f.reasonCode) ?? firewallDraft.reasonCode;
          attachFirewall(firewallDraft, event.at);
          firewallDraft = undefined;
        }
        break;
      }
      case "run started":
        currentRun = { stages: [], steps: [], droppedSteps: [], notices: [] };
        turnAt(event.at)?.orchestrator.push(currentRun);
        break;
      case "stage finished":
        currentRun?.stages.push({
          stage: str(f.stage) ?? "?",
          ...(num(f.stepIndex) !== undefined ? { stepIndex: num(f.stepIndex)! } : {}),
          ...(str(f.decision) ? { decision: str(f.decision)! } : {}),
          ...(str(f.reasonCode) ? { reasonCode: str(f.reasonCode)! } : {}),
        });
        break;
      case "run finished":
        if (currentRun) {
          currentRun.status = str(f.status);
          currentRun.failedStage = str(f.stage);
        }
        break;
      case "run output (llm)": {
        const result = (f.result ?? {}) as Record<string, unknown>;
        if (!currentRun) break;
        const simulation = (result.simulation ?? {}) as Record<string, unknown>;
        const steps = (simulation.steps ?? result.originalOutcomes ?? []) as Record<string, unknown>[];
        currentRun.steps = steps.map((s) => ({
          stepIndex: num(s.stepIndex ?? s.step) ?? 0,
          kind: str(s.kind),
          status: str(s.status),
          reasonCode: (s.reasonCode as string | null | undefined) ?? null,
        }));
        currentRun.droppedSteps = ((result.droppedSteps ?? []) as Record<string, unknown>[]).map((d) => ({
          stepIndex: num(d.stepIndex) ?? 0,
          reasonCode: str(d.reasonCode),
        }));
        currentRun.notices = Array.isArray(simulation.notices) ? simulation.notices.map(String) : [];
        currentRun.status = str(result.status) ?? currentRun.status;
        break;
      }
    }
  }
  for (const { at, review } of reviewOutputs) turnAt(at)?.reviews.push(review);

  function attachFirewall(info: FirewallInfo, at: number): void {
    // The firewall runs before the agent's turn.start for user prompts; tool-output scans run inside a turn.
    const target = info.source === "USER" ? nextTurnAfter(at - 2000) ?? turnAt(at) : turnAt(at);
    if (info.source === "USER") lastUserFirewall = info;
    // After an approved seed-word review chat re-runs the firewall on the same prompt; the re-run replaces
    // the review-required result instead of showing up as an extra turn.
    if (info.source === "USER" && target?.firewall?.reasonCode === "SEED_WORD_REVIEW_REQUIRED" && target.firewall.seedReview) {
      info.seedReview = target.firewall.seedReview;
      target.firewall = info;
      return;
    }
    if (target && !target.firewall) {
      target.firewall = info;
    } else if (!target || info.source === "USER") {
      // Blocked prompts never reach the agent, so there is no turn to attach to.
      sorted.push({ turnId: "(no agent turn)", startedAt: at, firewall: info, tools: [], orchestrator: [], reviews: [], questionSaved: false });
      sorted.sort((a, b) => a.startedAt - b.startedAt);
    }
  }

  return sorted
    .filter((turn) => turn.startedAt >= from - 5000 && turn.startedAt <= to + 5000)
    .map(({ startedAt: _ignored, ...turn }) => turn);
}

function handleAgentLine(turn: TurnTimeline, event: string, rest: string): void {
  const kv = parseKv(rest);
  switch (event) {
    case "run.created":
      turn.historyLength = num(kv.history);
      break;
    case "tool.start": {
      const argsIndex = rest.indexOf("args=");
      turn.tools.push({ tool: kv.tool ?? "?", ...(argsIndex >= 0 ? { args: rest.slice(argsIndex + 5) } : {}), status: "started" });
      break;
    }
    case "tool.end":
    case "tool.failed": {
      const open = [...turn.tools].reverse().find((t) => t.tool === kv.tool && t.status === "started");
      const target = open ?? { tool: kv.tool ?? "?", status: "started" as const };
      if (!open) turn.tools.push(target);
      target.status = event === "tool.failed" ? "failed" : "ok";
      if (kv.status) target.hostStatus = kv.status;
      if (kv.code) target.code = kv.code;
      if (kv.ms) target.ms = Number(kv.ms);
      break;
    }
    case "budget.exceeded":
      turn.budget = rest;
      break;
    case "model.error":
      turn.modelError = rest.replace(/ tools=.*$/, "");
      break;
    case "model.end":
      turn.modelEnd = {
        status: kv.status,
        toolCalls: num(kv.toolCalls),
        requests: num(kv.requests),
        inTokens: num(kv.inTokens),
        outTokens: num(kv.outTokens),
        totalTokens: num(kv.totalTokens),
      };
      break;
    case "run.result":
      turn.runStatus = kv.status;
      break;
    case "question.saved":
      turn.questionSaved = true;
      break;
  }
}

function firewallStageDetail(f: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(f.flags) && f.flags.length) parts.push(`flags ${f.flags.join(",")}`);
  if (f.decoded_segments) parts.push(`decoded ${f.decoded_segments}`);
  if (f.secret_detected !== undefined) parts.push(`secret ${f.secret_detected ? "DETECTED" : "none"}${f.reason_code ? ` (${f.reason_code})` : ""}`);
  if (f.entity_counts && typeof f.entity_counts === "object") {
    const counts = Object.entries(f.entity_counts as Record<string, number>).map(([k, v]) => `${k} x${v}`).join(", ");
    parts.push(`entities ${counts || "none"}`);
  }
  if (f.verdict !== undefined) parts.push(`verdict ${f.verdict}`);
  if (f.injection_score !== undefined) parts.push(`injection score ${Number(f.injection_score).toFixed(4)}`);
  if (f.placeholder_count !== undefined) parts.push(`placeholders ${f.placeholder_count}`);
  if (f.stop === true) parts.push("STOPPED");
  return parts.join("; ") || "ok";
}

/** Parses pino-pretty field lines ("    key: value", nested JSON for objects/arrays). */
function parseFields(lines: string[]): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (let i = 0; i < lines.length; i++) {
    const match = /^ {4}([A-Za-z_][\w]*): (.*)$/.exec(lines[i]!);
    if (!match) continue;
    const [, key, raw] = match;
    if (raw === "{" || raw === "[") {
      const close = raw === "{" ? "}" : "]";
      const block = [raw];
      while (i + 1 < lines.length && !new RegExp(`^ {4}\\${close}`).test(lines[i + 1]!)) block.push(lines[++i]!);
      if (i + 1 < lines.length) block.push(lines[++i]!.trim());
      try {
        fields[key!] = JSON.parse(block.join("\n"));
      } catch {
        fields[key!] = block.join(" ");
      }
      continue;
    }
    try {
      fields[key!] = JSON.parse(raw!);
    } catch {
      fields[key!] = raw;
    }
  }
  return fields;
}

function parseKv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of text.matchAll(/(\w+)=(\S+)/g)) {
    if (!(match[1]! in out)) out[match[1]!] = match[2]!;
  }
  return out;
}

function parseReview(json: string): ReviewInfo | undefined {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    return {
      decision: str(parsed.decision),
      mode: str(parsed.mode),
      findings: Array.isArray(parsed.findings) ? parsed.findings.map(String) : [],
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : [],
    };
  } catch {
    return undefined;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}
