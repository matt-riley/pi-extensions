import { test } from "node:test";
import assert from "node:assert/strict";

import { step } from "../lifecycle.mjs";

const ARGS = {
  metric: "node bench.mjs",
  gate: "npm test",
  target: 20,
  direction: "lower",
  max: 5,
  min: 1,
  runs: 3,
  task: "speed up parsing",
};
const BEST = { median: 41, min: 40, max: 42 };
const LOG = "/r/climb-a.tsv";

const begin = (over = {}, best = BEST) =>
  step(undefined, {
    type: "start",
    args: { ...ARGS, ...over },
    best,
    tree: "t0",
    logPath: LOG,
    at: "2026-12-01T10:00:00.000Z",
  });
const running = (over) => begin(over).state;
const effect = (result, type) => result.effects.find((e) => e.type === type);
const settled = (state, tree, outcome = "completed") =>
  step(state, { type: "settled", outcome, tree });
const measured = (state, samples, tree = "t1", extra = {}) =>
  step(state, {
    type: "measured",
    tree,
    hypothesis: "memoise",
    obs: { gateCode: 0, samples, workOk: true },
    ...extra,
  });

test("start: a baseline short of the target begins a running loop with its plan, log row and kickoff", () => {
  const result = begin();
  assert.equal(result.state.phase, "running");
  assert.equal(result.state.iteration, 0);
  assert.deepEqual(result.state.best, BEST);
  assert.deepEqual(effect(result, "plan").plan, {
    version: 1,
    status: "running",
    args: ARGS,
    baseline: BEST,
    best: BEST,
    iteration: 0,
    kept: 0,
    awaitingRevert: false,
    acceptedTree: "t0",
    treeId: "t0",
    logPath: LOG,
    startedAt: "2026-12-01T10:00:00.000Z",
  });
  assert.deepEqual(effect(result, "log").cells, [
    0,
    "baseline",
    "",
    41,
    "[40, 42]",
    "pass",
    "baseline (tree t0)",
  ]);
  assert.equal(effect(result, "status").text, "climb 0/5 best 41");
  assert.match(effect(result, "kickoff").content, /Baseline: 41 \[40, 42\]/);
});

test("start: a baseline that already meets the target finishes at once and sends nothing", () => {
  const result = begin({}, { median: 15, min: 14, max: 16 });
  assert.equal(result.state.phase, "done");
  assert.match(effect(result, "notify").title, /baseline 15 \[14, 16\] already meets target 20/);
  assert.equal(effect(result, "plan").plan.status, "done");
  assert.equal(effect(result, "kickoff"), undefined);
});

test("start: refused while a loop is already running", () => {
  const state = running();
  const result = step(state, {
    type: "start",
    args: ARGS,
    best: BEST,
    tree: "t0",
    logPath: LOG,
    at: "x",
  });
  assert.equal(result.state, state);
  assert.equal(effect(result, "notify").level, "error");
  assert.deepEqual(
    result.effects.map((e) => e.type),
    ["notify"],
  );
});

test("settled: an aborted or errored run halts the loop and says so", () => {
  const result = settled(running(), "t0", "aborted");
  assert.equal(result.state.phase, "halted");
  assert.match(effect(result, "notify").title, /run aborted; loop stopped/);
  assert.match(effect(result, "log").cells.at(-1), /run aborted/);
  assert.equal(effect(result, "plan").plan.status, "halted");
});

test("settled: an unreadable tree halts the loop", () => {
  const result = settled(running(), null);
  assert.equal(result.state.phase, "halted");
  assert.match(effect(result, "notify").title, /cannot read the git tree/);
});

test("settled: nothing changed counts no attempt, and the third idle settle halts", () => {
  let result = settled(running(), "t0");
  assert.equal(result.state.idle, 1);
  assert.match(effect(result, "continue").content, /nothing changed/);
  assert.equal(effect(result, "log").cells.at(-1), "unchanged");
  result = settled(result.state, "t0");
  result = settled(result.state, "t0");
  assert.equal(result.state.phase, "halted");
  assert.match(effect(result, "notify").title, /stopped after 3 settles with no attempt counted/);
  assert.equal(effect(result, "continue"), undefined);
});

test("settled: a changed tree asks for a measurement", () => {
  const result = settled(running(), "t1");
  assert.deepEqual(
    result.effects.map((e) => e.type),
    ["measure"],
  );
  assert.equal(result.state.idle, 0);
});

test("measured: a clear improvement is kept, becomes the accepted state, and goes on", () => {
  const result = measured(running(), [30, 31, 32]);
  assert.equal(result.state.phase, "running");
  assert.equal(result.state.iteration, 1);
  assert.equal(result.state.kept, 1);
  assert.deepEqual(result.state.best, { median: 31, min: 30, max: 32 });
  assert.equal(result.state.acceptedTree, "t1");
  assert.equal(result.state.awaitingRevert, false);
  assert.deepEqual(effect(result, "log").cells, [
    1,
    "memoise",
    "41 [40, 42]",
    31,
    "[30, 32]",
    "pass",
    "kept: median 41 -> 31 (tree t1)",
  ]);
  assert.match(effect(result, "continue").content, /^\/climb attempt 1\/5: kept/);
  assert.equal(effect(result, "status").text, "climb 1/5 best 31");
  assert.equal(effect(result, "plan").plan.best.median, 31);
  assert.equal(effect(result, "plan").plan.treeId, "t1");
});

test("measured: overlapping ranges are rejected, the best stays, and a revert is awaited", () => {
  const result = measured(running(), [39, 41, 43]);
  assert.equal(result.state.iteration, 1);
  assert.equal(result.state.kept, 0);
  assert.deepEqual(result.state.best, BEST);
  assert.equal(result.state.acceptedTree, "t0");
  assert.equal(result.state.awaitingRevert, true);
  assert.match(
    effect(result, "log").cells.at(-1),
    /^rejected: ranges overlap the best accepted run/,
  );
  assert.match(effect(result, "continue").content, /Revert this attempt in full/);
  assert.equal(effect(result, "plan").plan.awaitingRevert, true);
});

test("measured: a failing gate rejects and names the exit code in the log", () => {
  const result = step(running(), {
    type: "measured",
    tree: "t1",
    hypothesis: "",
    obs: { gateCode: 2, samples: [], workOk: false },
  });
  const cells = effect(result, "log").cells;
  assert.equal(cells[5], "gate exited 2");
  assert.match(cells[6], /^rejected: gate exited 2/);
});

test("measured: a kept attempt that reaches the target ends the run as done", () => {
  const result = measured(running(), [10, 11, 12]);
  assert.equal(result.state.phase, "done");
  assert.equal(
    effect(result, "notify").title,
    "climb: target 20 reached, best 11 [10, 12] after 1 attempt(s), 1 kept",
  );
  assert.equal(effect(result, "continue"), undefined);
  assert.equal(effect(result, "plan").plan.status, "done");
  assert.deepEqual(effect(result, "status"), { type: "status" });
});

test("measured: the attempt cap ends the run as capped, and says if the last attempt must be reverted", () => {
  const result = measured(running({ max: 1 }), [39, 41, 43]);
  assert.equal(result.state.phase, "capped");
  assert.match(
    effect(result, "notify").title,
    /^climb: cap 1 reached, best 41 \[40, 42\], 0 kept; the last attempt was rejected, revert it$/,
  );
  assert.equal(effect(result, "notify").level, "warning");
  assert.equal(effect(result, "plan").plan.status, "capped");
});
