import assert from "node:assert/strict";
import { test } from "vitest";
import type { TraceEvent } from "../backend";
import { firewallFlagStatus } from "../TraceTimeline";

const event = (kind: string, status: TraceEvent["status"], output?: string): TraceEvent => ({
  id: 1, turnId: "turn", kind, label: "stage 4 prompt injection", status,
  ...(output ? { output } : {}), createdAt: 1,
});

test("shows a warning dot for suspicious and flagged firewall stages, including older traces", () => {
  assert.equal(firewallFlagStatus([event("firewall_stage", "success", '{"verdict":"SUSPICIOUS"}')]), "warning");
  assert.equal(firewallFlagStatus([event("firewall_stage", "success", '{"flags":["encoded_input"]}')]), "warning");
  assert.equal(firewallFlagStatus([event("external_firewall", "warning")]), "warning");
  assert.equal(firewallFlagStatus([event("firewall", "success", "Verdict: ALLOW; flags: audit_unavailable; placeholders: none")]), "warning");
  assert.equal(firewallFlagStatus([event("firewall_stage", "success", '{"flags":[],"verdict":"ALLOW"}')]), null);
});

test("shows an error dot when any firewall stage blocks or fails", () => {
  assert.equal(firewallFlagStatus([event("firewall_stage", "success", '{"verdict":"BLOCK"}')]), "failed");
  assert.equal(firewallFlagStatus([event("firewall_stage", "failed")]), "failed");
  assert.equal(firewallFlagStatus([event("firewall", "warning"), event("firewall_stage", "failed")]), "failed");
});
