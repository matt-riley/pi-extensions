import { test } from "node:test";
import assert from "node:assert/strict";

import { IDLE_LIMIT } from "../climb.mjs";
import { step } from "../lifecycle.mjs";

// Walks step() itself, driven the way climb-run.mjs drives it, along every sequence
// of up to DEPTH moves, and checks the ClimbLifecycle spec's invariants
// (specs/climb-lifecycle/README.md, "Properties") after every move. TLC checks the
// model exhaustively; this checks the code the model stands for, on short sequences.
// Bounds match the spec's configs: MaxAttempts 3, MinAttempts 2, IdleLimit 3, three trees.
const MAX = 3;
const MIN = 2;
const DEPTH = 7;
const TREES = ["t0", "t1", "t2"];
const ARGS = {
  metric: "node bench.mjs",
  gate: "npm test",
  target: 20,
  direction: "lower",
  max: MAX,
  min: MIN,
  runs: 3,
  task: "speed up parsing",
};
const LOG = "/r/climb-a.tsv";
const PHASES = new Set(["running", "paused", "halted", "done", "capped", "stopped"]);
const RESUMABLE = new Set(["running", "paused", "halted"]);

const baseline = (meets) =>
  meets ? { median: 15, min: 14, max: 16 } : { median: 41, min: 40, max: 42 };
// Measured attempts, by outcome, relative to the current best so a keep can follow a keep:
// a clear improvement that stays short of the target, one that reaches it, or a rejection.
const obsFor = (kind, best) => {
  let v = best.max + 5;
  if (kind === "keep") v = Math.max(best.min - 2, ARGS.target + 1);
  if (kind === "keepReached") v = ARGS.target - 5;
  return { gateCode: 0, samples: [v, v, v], workOk: true };
};
const OBS_KINDS = ["keep", "keepReached", "reject"];
const REJECT = { gateCode: 0, samples: [50, 50, 50], workOk: true };

const initial = (tree) => ({
  loop: undefined, // in memory only while running, as apply() keeps it
  plan: undefined, // the plan file
  pending: undefined, // the newest plan whose save failed (unsaved)
  tree,
  untilActive: false,
  truth: "none", // ghost: the phase the run is really in, whatever the plan says
  attempts: 0, // ghost: attempts measured since this run's start
  resurrected: false, // ghost: a run was resumed from a phase that is not resumable
  run: 0, // ghost: which start this is, so a later run's plan is not mistaken for this one's
});

/** Apply a step() result as apply() does: keep the loop only while running, write the plan (or hold it if the save fails). */
function apply(w, result, writeFails) {
  const next = { ...w };
  next.loop = result.state?.phase === "running" ? result.state : undefined;
  const written = result.effects.find((e) => e.type === "plan");
  if (written) {
    next.truth = written.plan.status;
    const plan = { ...written.plan, run: w.run };
    if (writeFails) next.pending = plan;
    else {
      next.plan = plan;
      next.pending = undefined;
    }
  }
  return next;
}

const known = (w) => w.pending ?? w.plan;

/** The world's moves: each step() event with its inputs, plus what happens around step(). */
function moves({ writeCanFail }) {
  const list = [];
  for (const meets of [false, true])
    list.push({ name: `start(${meets ? "met" : "short"})`, run: (w, f) => start(w, meets, f) });
  for (const obs of OBS_KINDS)
    list.push({
      name: `settled(completed,${obs})`,
      run: (w, f) => settle(w, "completed", w.tree, obs, f),
    });
  list.push({
    name: "settled(unreadable)",
    run: (w, f) => settle(w, "completed", undefined, "reject", f),
  });
  list.push({
    name: "settled(aborted)",
    run: (w, f) => settle(w, "aborted", undefined, "reject", f),
  });
  list.push({ name: "pause", event: (w) => ({ type: "pause", tree: w.tree }) });
  list.push({ name: "pause(unreadable)", event: () => ({ type: "pause", tree: undefined }) });
  for (const type of ["stop", "session_reset", "compacted"])
    list.push({ name: type, event: () => ({ type }) });
  // A "measured" event only ever follows a settle that asked for a measurement (done inside
  // settle() above); on its own, climb-run.mjs never sends one, so it is only sent with no loop.
  list.push({
    name: "measured(no loop)",
    run: (w, f) =>
      w.loop
        ? w
        : apply(
            w,
            step(w.loop, { type: "measured", obs: REJECT, hypothesis: "", tree: w.tree }),
            f,
          ),
  });
  list.push({ name: "resume", run: (w, f) => resume(w, w.tree, f) });
  list.push({ name: "resume(unreadable)", run: (w, f) => resume(w, undefined, f) });
  for (const tree of TREES) list.push({ name: `edit(${tree})`, run: (w) => ({ ...w, tree }) });
  list.push({
    name: "untilStart",
    run: (w) => (w.untilActive || w.loop ? w : { ...w, untilActive: true }),
  });
  list.push({ name: "untilStop", run: (w) => ({ ...w, untilActive: false }) });
  list.push({
    name: "crash",
    crash: true,
    run: (w) => ({ ...w, loop: undefined, pending: undefined }),
  });
  if (writeCanFail)
    for (const m of list.slice())
      if (!m.crash) list.push({ ...m, name: `${m.name}+writeFails`, writeFails: true });
  return list;
}

function start(w, meets, f) {
  // The command handler refuses to start while either loop runs.
  if (w.loop || w.untilActive) return w;
  const run = w.run + 1;
  const result = step(undefined, {
    type: "start",
    args: ARGS,
    best: baseline(meets),
    tree: w.tree,
    logPath: LOG,
    at: "2026-12-01T10:00:00.000Z",
  });
  return { ...apply({ ...w, run }, result, f), attempts: 0, resurrected: false };
}

function settle(w, outcome, tree, obs, f) {
  if (!w.loop) return w;
  let result = step(w.loop, { type: "settled", outcome, tree });
  let attempts = w.attempts;
  if (result.effects.some((e) => e.type === "measure")) {
    attempts += 1;
    result = step(result.state, {
      type: "measured",
      obs: obsFor(obs, w.loop.best),
      hypothesis: "h",
      tree,
    });
  }
  return { ...apply(w, result, f), attempts };
}

function resume(w, tree, f) {
  const plan = known(w);
  if (!plan) return w;
  const before = w.truth;
  const result = step(w.loop, { type: "resume", plan, tree, otherActive: w.untilActive });
  const next = apply(w, result, f);
  const resumed = !w.loop && next.loop !== undefined;
  // Only a plan from the current run counts: a finished earlier run is not this run.
  const sameRun = plan.run === w.run;
  return {
    ...next,
    resurrected: w.resurrected || (resumed && sameRun && !RESUMABLE.has(before)),
  };
}

function transition(w, move) {
  const f = Boolean(move.writeFails);
  if (move.run) return move.run(w, f);
  return apply(w, step(w.loop, move.event(w)), f);
}

const isRunning = (w) => w.loop !== undefined;

/** The spec's safety properties, as checks on the driven state. */
const INVARIANTS = {
  TypeOK: (w) =>
    (w.truth === "none" || PHASES.has(w.truth)) &&
    [w.plan, w.pending].every((p) => !p || PHASES.has(p.status)) &&
    (!w.loop || PHASES.has(w.loop.phase)),
  AttemptsBounded: (w) =>
    (!w.loop || w.loop.iteration < MAX) &&
    [w.plan, w.pending].every((p) => !p || p.iteration <= MAX),
  RunAttemptsBounded: (w) => w.attempts <= MAX,
  IdleBounded: (w) => !w.loop || w.loop.idle < IDLE_LIMIT,
  PlanMatchesLoop: (w) => !(w.loop && !w.pending) || w.plan?.status === "running",
  NoResurrection: (w) => !w.resurrected,
  NoTwoLoops: (w) => !(w.loop && w.untilActive),
};

const summary = (w) => ({
  phase: w.loop?.phase,
  iteration: w.loop?.iteration,
  idle: w.loop?.idle,
  plan: w.plan?.status,
  pending: w.pending?.status,
  truth: w.truth,
  attempts: w.attempts,
  tree: w.tree,
});

// Loop records differ in key order depending on how they were built, so key by named fields.
const LOOP_FIELDS = [
  "phase",
  "iteration",
  "idle",
  "kept",
  "awaitingRevert",
  "acceptedTree",
  "treeId",
];
const PLAN_FIELDS = [
  "status",
  "iteration",
  "kept",
  "awaitingRevert",
  "acceptedTree",
  "treeId",
  "run",
];
const rec = (r, fields) =>
  r && [fields.map((f) => r[f]), r.best?.median, r.best?.min, r.best?.max, r.baseline?.median];
const key = (w) =>
  JSON.stringify([
    rec(w.loop, LOOP_FIELDS),
    rec(w.plan, PLAN_FIELDS),
    rec(w.pending, PLAN_FIELDS),
    w.tree,
    w.untilActive,
    w.truth,
    w.attempts,
    w.resurrected,
    w.run,
  ]);

/**
 * Depth-first along every sequence of up to DEPTH moves. A state is expanded again
 * only when reached sooner than before, so each state is checked at its shortest depth.
 */
const cache = new Map();

/** Every state the walk reaches, with its shortest trace; each setting is walked once. */
function walked(options, skip = new Set()) {
  const id = JSON.stringify([options, [...skip].sort()]);
  if (!cache.has(id)) {
    const found = [];
    walk(options, (w, trace) => found.push([w, trace]), skip);
    cache.set(id, found);
  }
  return cache.get(id);
}

function walk(options, visit, skip = new Set()) {
  const all = moves(options);
  const best = new Map();
  let count = 0;
  const go = (w, depth, trace) => {
    const k = key(w);
    if (best.has(k) && best.get(k) <= depth) return;
    best.set(k, depth);
    count += 1;
    for (const [name, holds] of Object.entries(INVARIANTS)) {
      if (skip.has(name)) continue;
      assert.ok(
        holds(w),
        `${name} broken after ${trace.join(" -> ") || "start"}: ${JSON.stringify(summary(w))}`,
      );
    }
    visit(w, trace);
    if (depth === DEPTH) return;
    for (const move of all) {
      if (move.crash && !options.canCrash) continue;
      go(transition(w, move), depth + 1, [...trace, move.name]);
    }
  };
  for (const tree of TREES) go(initial(tree), 0, []);
  return count;
}

test("every plan write lands, the process can crash: every safety property holds", () => {
  const count = walked({ writeCanFail: false, canCrash: true }).length;
  assert.ok(count > 100, `walked ${count} states`);
});

test("plan writes may fail, the process stays up: every safety property holds", () => {
  const count = walked({ writeCanFail: true, canCrash: false }).length;
  assert.ok(count > 100, `walked ${count} states`);
});

test("plan writes may fail and the process may crash: every property but the documented limit holds", () => {
  // specs/climb-lifecycle/README.md, "Known limit": NoResurrection and RunAttemptsBounded fail here.
  walked({ writeCanFail: true, canCrash: true }, new Set(["NoResurrection", "RunAttemptsBounded"]));
});

test("stop ends a running loop, and the stopped run is not resumed while its plan is current", () => {
  let stops = 0;
  for (const [w] of walked({ writeCanFail: false, canCrash: true })) {
    if (!isRunning(w)) continue;
    const stopped = transition(w, { name: "stop", event: () => ({ type: "stop" }) });
    assert.equal(stopped.loop, undefined, "stop ends the loop");
    assert.equal(stopped.truth, "stopped");
    assert.equal(
      resume(stopped, stopped.tree, false).loop,
      undefined,
      "a stopped run is not resumed",
    );
    stops += 1;
  }
  assert.ok(stops > 0, "saw running loops to stop");
});

test("the attempt cap ends the run as capped, and a capped run is not resumed", () => {
  let caps = 0;
  for (const [w, trace] of walked({ writeCanFail: false, canCrash: true })) {
    if (w.truth !== "capped" || w.loop) continue;
    assert.ok(w.plan.iteration >= MAX, `capped at ${w.plan.iteration} after ${trace.join(" -> ")}`);
    for (const tree of TREES)
      assert.equal(
        resume({ ...w, tree }, tree, false).loop,
        undefined,
        "a capped run is not resumed",
      );
    caps += 1;
  }
  assert.ok(caps > 0, "saw capped runs");
});

test("attempts stay within the cap across pauses and resumes", () => {
  let resumed = 0;
  for (const [w] of walked({ writeCanFail: true, canCrash: false })) {
    if (w.loop && w.attempts > 0) resumed += 1;
    assert.ok(w.attempts <= MAX);
    if (w.loop) assert.ok(w.loop.iteration < MAX);
  }
  assert.ok(resumed > 0);
});

test("a running loop stops running within a few settles, so the run terminates", () => {
  // Terminates, under the assumption that the agent keeps settling: from every running
  // state, every path of completed settles leaves the running phase.
  const settles = moves({ writeCanFail: false }).filter((m) => m.name.startsWith("settled("));
  const bound = MAX * 2 + IDLE_LIMIT;
  let checked = 0;
  const follow = (w, depth, trace) => {
    if (!isRunning(w)) return;
    assert.ok(depth < bound, `still running after ${trace.join(" -> ")}`);
    for (const m of settles) follow(transition(w, m), depth + 1, [...trace, m.name]);
  };
  for (const [w] of walked({ writeCanFail: false, canCrash: true })) {
    if (!isRunning(w)) continue;
    follow(w, 0, []);
    checked += 1;
  }
  assert.ok(checked > 0);
});
