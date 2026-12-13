import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DIAGNOSIS_TOOL,
  NUDGE_TEXT,
  STALL_NUDGE_AT,
  appendNudge,
  createNudgeState,
  observeToolResult,
  resetNudgeState,
  stallText,
} from "../nudge.mjs";

test("nudges once on a failure, then stays quiet until a diagnosis happens", () => {
  const state = createNudgeState();

  const first = observeToolResult(state, { toolName: "bash", isError: true });
  assert.equal(first.nudge, true);
  assert.equal(first.text, NUDGE_TEXT);

  const second = observeToolResult(state, { toolName: "bash", isError: true });
  assert.equal(second.nudge, false, "one reminder per failure streak, not per tool call");
  assert.equal(second.unaddressed, true);
});

test("a diagnosis call clears the streak and re-arms the reminder", () => {
  const state = createNudgeState();
  observeToolResult(state, { toolName: "bash", isError: true });

  observeToolResult(state, { toolName: DIAGNOSIS_TOOL, isError: false });
  assert.equal(state.unaddressed, false);
  assert.equal(state.nudged, false);

  const next = observeToolResult(state, { toolName: "bash", isError: true });
  assert.equal(next.nudge, true, "a later, unrelated failure deserves its own nudge");
});

test("a failed diagnosis call does not count as the diagnosis", () => {
  const state = createNudgeState();
  observeToolResult(state, { toolName: "bash", isError: true });
  const result = observeToolResult(state, { toolName: DIAGNOSIS_TOOL, isError: true });
  assert.equal(result.nudge, false, "never nudge about the diagnosis tool itself");
  assert.equal(state.unaddressed, false);
});

test("successes never nudge and never clear a failure", () => {
  const state = createNudgeState();
  observeToolResult(state, { toolName: "bash", isError: true });

  const success = observeToolResult(state, { toolName: "bash", isError: false });
  assert.equal(success.nudge, false);
  assert.equal(success.unaddressed, true, "a passing grep does not mean the failing test passed");

  const clean = observeToolResult(createNudgeState(), { toolName: "read", isError: false });
  assert.equal(clean.nudge, false);
});

test("handles missing fields defensively", () => {
  const state = createNudgeState();
  assert.equal(observeToolResult(state, {}).nudge, false);
  assert.equal(observeToolResult(state, undefined).nudge, false);
});

test("resetNudgeState clears everything for a new session", () => {
  const state = createNudgeState();
  observeToolResult(state, { toolName: "bash", isError: true });
  // The triage half spends judgments per session; a new session gets them back.
  state.seen.add("a failure");
  state.echo = "pending";
  state.judged = 3;
  resetNudgeState(state);
  assert.deepEqual(state, {
    unaddressed: false,
    nudged: false,
    seen: new Set(),
    echo: null,
    judged: 0,
    readOnly: 0,
    stalled: false,
  });
});

test("an unbroken run of read-only calls nudges once, at the threshold", () => {
  const state = createNudgeState();
  for (let i = 1; i < STALL_NUDGE_AT; i += 1) {
    const quiet = observeToolResult(state, { toolName: "read", isError: false });
    assert.equal(quiet.stallText, undefined, `no reminder at ${i} reads`);
  }

  const atThreshold = observeToolResult(state, { toolName: "code_search", isError: false });
  assert.equal(atThreshold.stallText, stallText(STALL_NUDGE_AT));
  assert.equal(atThreshold.nudge, false, "reading a lot is not a failure");

  const after = observeToolResult(state, { toolName: "read", isError: false });
  assert.equal(after.stallText, undefined, "one reminder per run, not per read");
});

test("a mutating call ends the run and lets a later run nudge again", () => {
  const state = createNudgeState();
  for (let i = 0; i < STALL_NUDGE_AT - 1; i += 1) {
    observeToolResult(state, { toolName: "read", isError: false });
  }
  observeToolResult(state, { toolName: "write", isError: false });
  assert.equal(state.readOnly, 0, "writing resets the count");

  const missed = observeToolResult(state, { toolName: "read", isError: false });
  assert.equal(missed.stallText, undefined, "a single read after a change is not a stall");

  for (let i = 1; i < STALL_NUDGE_AT - 1; i += 1) {
    observeToolResult(state, { toolName: "read", isError: false });
  }
  const second = observeToolResult(state, { toolName: "read", isError: false });
  assert.equal(second.stallText, stallText(STALL_NUDGE_AT), "a fresh run earns its own reminder");
});

test("appendNudge adds a block without touching the original content", () => {
  const content = [{ type: "text", text: "boom" }];
  const patched = appendNudge(content, NUDGE_TEXT);
  assert.equal(content.length, 1, "the caller's array is left alone");
  assert.deepEqual(patched, [
    { type: "text", text: "boom" },
    { type: "text", text: NUDGE_TEXT },
  ]);
  assert.equal(appendNudge(undefined, NUDGE_TEXT), undefined);
});
