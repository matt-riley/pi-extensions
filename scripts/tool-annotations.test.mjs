import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";

import {
  LOCAL_DESTRUCTIVE,
  LOCAL_READ,
  OPEN_DESTRUCTIVE,
  OPEN_READ,
  OWNED_TOOL_NAMES,
} from "../shared/tool-annotations.mjs";
import { loadRegistrations } from "./registration.mjs";

// exposure "deferred" is the rare-tool set. Plan-mode tools are activated by
// the mode. Everything else stays direct unless explicitly listed below:
// Pi registers tool_search inactive, so a deferred tool with no activator
// would leave the prompt along with the guideline that tells the model to
// use it. A tool missing from this map fails the check.
const EXPECTED = new Map([
  ["repo_map", { annotations: LOCAL_READ, deferred: false }],
  ["code_search", { annotations: LOCAL_READ, deferred: false }],
  ["file_outline", { annotations: LOCAL_READ, deferred: false }],
  ["find_definition", { annotations: LOCAL_READ, deferred: false }],
  ["skill_select", { annotations: LOCAL_READ, deferred: false }],
  ["view_context", { annotations: LOCAL_READ, deferred: false }],
  ["web_fetch", { annotations: OPEN_READ, deferred: false }],
  ["web_search", { annotations: OPEN_READ, deferred: false }],
  ["typesafe_ask", { annotations: OPEN_READ, deferred: false }],
  ["read_relevant", { annotations: OPEN_READ, deferred: false }],
  ["self_compact", { annotations: LOCAL_DESTRUCTIVE, deferred: false }],
  ["subagent", { annotations: OPEN_DESTRUCTIVE, deferred: false }],
  ["web_answer", { annotations: OPEN_READ, deferred: true }],
  ["batch_web_fetch", { annotations: OPEN_READ, deferred: true }],
  ["lint_change", { annotations: OPEN_READ, deferred: true }],
  [
    "present_response",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      deferred: false,
    },
  ],
  ["compare_designs", { annotations: LOCAL_READ, deferred: true }],
  ["verify_findings", { annotations: OPEN_READ, deferred: true }],
  ["blast_radius", { annotations: LOCAL_READ, deferred: true }],
  ["watch_pr", { annotations: OPEN_READ, deferred: true }],
  ["terminal_start", { annotations: OPEN_DESTRUCTIVE, deferred: true }],
  ["terminal_read", { annotations: LOCAL_READ, deferred: true }],
  ["terminal_list", { annotations: LOCAL_READ, deferred: true }],
  ["terminal_send", { annotations: LOCAL_DESTRUCTIVE, deferred: true }],
  ["terminal_stop", { annotations: LOCAL_DESTRUCTIVE, deferred: true }],
  ["find_code", { annotations: OPEN_READ, deferred: true }],
  ["diagnosis_checkpoint", { annotations: LOCAL_READ, deferred: true }],
  ["measure_command", { annotations: LOCAL_DESTRUCTIVE, deferred: true }],
  ["plan_mode_question", { annotations: OPEN_READ, deferred: true }],
  ["plan_fetch_url", { annotations: OPEN_READ, deferred: true }],
  ["plan_scout", { annotations: LOCAL_READ, deferred: true }],
  ["plan_mode_complete", { annotations: OPEN_DESTRUCTIVE, deferred: true }],
  ["doctor_report", { annotations: LOCAL_READ, deferred: true }],
  ["architecture_check", { annotations: LOCAL_READ, deferred: true }],
  ["affected_tests", { annotations: LOCAL_READ, deferred: true }],
  ["decision_log", { annotations: LOCAL_DESTRUCTIVE, deferred: true }],
  ["audit_findings", { annotations: LOCAL_DESTRUCTIVE, deferred: true }],
  ["review_panel", { annotations: LOCAL_READ, deferred: true }],
  ["swarm_report", { annotations: LOCAL_READ, deferred: true }],
  ["rerun_findings", { annotations: LOCAL_DESTRUCTIVE, deferred: true }],
  ["find_references", { annotations: LOCAL_READ, deferred: true }],
  ["docs_drift", { annotations: LOCAL_READ, deferred: true }],
  ["quality_scan", { annotations: LOCAL_READ, deferred: true }],
  ["change_health", { annotations: LOCAL_READ, deferred: true }],
  ["empirical_research_record", { annotations: LOCAL_DESTRUCTIVE, deferred: true }],
]);

test("every tool declares annotations and only rare tools are deferred", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const { results, tools } = await loadRegistrations(root);
  const failed = results.filter((result) => !result.ok);
  assert.deepEqual(
    failed.map((result) => `${result.name}: ${result.detail}`),
    [],
  );
  assert.equal(
    tools.length,
    EXPECTED.size,
    `every registered tool needs an EXPECTED entry here; registered: ${tools.map((tool) => tool.name).join(", ")}`,
  );
  assert.deepEqual(
    [...OWNED_TOOL_NAMES].sort(),
    [...EXPECTED.keys()].sort(),
    "OWNED_TOOL_NAMES in shared/tool-annotations.mjs must list exactly the tools in EXPECTED here",
  );

  const seen = new Set();
  for (const tool of tools) {
    const expected = EXPECTED.get(tool.name);
    assert.ok(
      expected,
      `${tool.name} is missing annotations coverage — add it to EXPECTED here and to OWNED_TOOL_NAMES in shared/tool-annotations.mjs`,
    );
    assert.equal(
      typeof tool.annotations?.readOnlyHint,
      "boolean",
      `${tool.name} must declare annotations in pi.registerTool(...)`,
    );
    assert.equal(typeof tool.annotations?.destructiveHint, "boolean", tool.name);
    assert.equal(typeof tool.annotations?.openWorldHint, "boolean", tool.name);
    assert.deepEqual(tool.annotations, expected.annotations, tool.name);
    assert.equal(tool.exposure === "deferred", expected.deferred, tool.name);
    if (tool.annotations.readOnlyHint) {
      assert.equal(tool.annotations.destructiveHint, false, tool.name);
    }
    seen.add(tool.name);
  }
  for (const name of EXPECTED.keys()) {
    assert.ok(seen.has(name), `${name} was not registered`);
  }
});
