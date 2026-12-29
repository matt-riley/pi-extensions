import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TERMINAL_PHASES, step } from "../research-lifecycle.mjs";

function keyOf(state) {
  if (!state) return "none";
  return JSON.stringify([
    state.phase,
    state.allowExperiments,
    state.worktree ?? null,
    state.pendingOutcome ?? null,
    state.verdict ?? null,
  ]);
}

const EVENTS = [
  { type: "start", ask: "Test ask", allowExperiments: true },
  { type: "start", ask: "Test ask", allowExperiments: false },
  { type: "files_loaded", ok: true },
  { type: "files_loaded", ok: false, reason: "missing" },
  { type: "checks_recorded" },
  { type: "worktree_created", worktree: "wt-1" },
  { type: "experiment_finished", ran: true, gatePassed: true },
  { type: "experiment_finished", ran: false, gatePassed: false },
  { type: "verdict_computed", verdict: "proceed" },
  { type: "verdict_computed", verdict: "dont-proceed" },
  { type: "verdict_computed", verdict: "cant-tell" },
  { type: "worktree_cleaned" },
  { type: "interrupt", reason: "user cancelled" },
  { type: "error", reason: "command failed" },
];

describe("research-lifecycle exhaustive walker", () => {
  it("explores all reachable states and enforces cleanup, no-resurrection, and allowExperiments invariants", () => {
    const queue = [undefined];
    const seen = new Set([keyOf(undefined)]);
    let transitions = 0;

    while (queue.length > 0) {
      const current = queue.shift();
      for (const event of EVENTS) {
        const { state: next, effects } = step(current, event);
        transitions += 1;

        assert.ok(Array.isArray(effects), "effects must be an array");

        // Invariant 1: terminal states are final (no resurrection).
        if (current && TERMINAL_PHASES.has(current.phase)) {
          assert.equal(next.phase, current.phase, "terminal phase must not change");
          assert.equal(next.worktree, null, "terminal phase must never hold a worktree");
        }

        // Invariant 2: terminal states never hold a throwaway worktree.
        if (next && TERMINAL_PHASES.has(next.phase)) {
          assert.equal(next.worktree, null, "terminal state leaked worktree");
        }

        // Invariant 3: allowExperiments=false never creates a worktree.
        if (next && next.allowExperiments === false) {
          assert.equal(next.worktree, null, "worktree created when allowExperiments=false");
        }

        // Invariant 4: interrupt or error while a worktree exists must route through cleaning and emit cleanup_worktree.
        if (
          current &&
          !TERMINAL_PHASES.has(current.phase) &&
          current.phase !== "cleaning" &&
          current.worktree &&
          (event.type === "interrupt" || event.type === "error")
        ) {
          assert.equal(next.phase, "cleaning", "interrupted worktree must enter cleaning phase");
          assert.ok(
            effects.some((e) => e.type === "cleanup_worktree" && e.worktree === current.worktree),
            "must emit cleanup_worktree effect",
          );
        }

        const k = keyOf(next);
        if (!seen.has(k)) {
          seen.add(k);
          queue.push(next);
        }
      }
    }

    assert.ok(seen.size >= 10, `expected meaningful state space, got ${seen.size}`);
    assert.ok(transitions > 100, `expected >100 transitions, got ${transitions}`);
  });
});
