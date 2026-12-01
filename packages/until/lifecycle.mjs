// lifecycle.mjs — the /climb run lifecycle as one pure function.
//
//   step(state, event) → { state, effects }
//
// `state` is undefined when no loop is in memory, otherwise a loop with a
// `phase`. `effects` are plain data (a log row, the plan file, a status line, a
// notification, a message to the agent, a measurement to take) that
// climb-run.mjs carries out. Nothing here reads a clock, a file or git, so every
// path through it can be walked by a test, or later by a state explorer.
//
// Phases: running · paused · halted (an interruption: Esc, an error, no
// progress) · done · capped · stopped. Only a paused or halted run, or one left
// "running" by a crash, can be resumed, and only by an explicit /climb resume.

import {
  IDLE_LIMIT,
  attemptMessage,
  climbKickoff,
  compactionReminder,
  decideClimb,
  formatRange,
  idleMessage,
  reachesTarget,
  resumeMessage,
} from "./climb.mjs";
import { planPathFor } from "./run-plan.mjs";

const ARG_KEYS = ["metric", "gate", "target", "direction", "max", "min", "runs", "task"];

const note = (title, level = "info") => ({ type: "notify", title, level });
const log = (cells) => ({ type: "log", cells });

/** The plan file's contents for a state. */
function planOf(state) {
  return {
    version: 1,
    status: state.phase,
    args: Object.fromEntries(ARG_KEYS.map((key) => [key, state[key]])),
    baseline: state.baseline,
    best: state.best,
    iteration: state.iteration,
    kept: state.kept,
    awaitingRevert: state.awaitingRevert,
    acceptedTree: state.acceptedTree,
    treeId: state.treeId,
    logPath: state.logPath,
    startedAt: state.startedAt,
  };
}

/** Move to a new state, always recording the plan. */
function move(state, patch, effects) {
  const next = { ...state, ...patch };
  return { state: next, effects: [...effects, { type: "plan", plan: planOf(next) }] };
}

function start(state, event) {
  if (state?.phase === "running")
    return { state, effects: [note("climb: a loop is already running; stop it first", "error")] };
  const { args, best, tree } = event;
  const base = {
    ...Object.fromEntries(ARG_KEYS.map((key) => [key, args[key]])),
    phase: "running",
    baseline: best,
    best,
    acceptedTree: tree,
    treeId: tree,
    iteration: 0,
    kept: 0,
    idle: 0,
    awaitingRevert: false,
    logPath: event.logPath,
    planPath: planPathFor(event.logPath),
    startedAt: event.at,
  };
  const baselineRow = log([
    0,
    "baseline",
    "",
    best.median,
    `[${best.min}, ${best.max}]`,
    "pass",
    `baseline (tree ${tree.slice(0, 12)})`,
  ]);
  if (reachesTarget(args.direction, best.median, args.target))
    return move(base, { phase: "done" }, [
      baselineRow,
      note(`climb: the baseline ${formatRange(best)} already meets target ${args.target}`),
    ]);
  return move(base, {}, [
    baselineRow,
    { type: "status", text: `climb 0/${args.max} best ${best.median}` },
    { type: "kickoff", content: climbKickoff(base) },
  ]);
}

function idle(state, tree, reason) {
  const count = state.idle + 1;
  const row = log([state.iteration, "", "", "", "", "", reason]);
  if (count >= IDLE_LIMIT)
    return move(state, { phase: "halted", idle: count, treeId: tree }, [
      row,
      { type: "status" },
      note(`climb: stopped after ${IDLE_LIMIT} settles with no attempt counted`, "warning"),
    ]);
  return move(state, { idle: count, treeId: tree }, [
    row,
    { type: "continue", content: idleMessage(reason) },
  ]);
}

function settled(state, event) {
  const { outcome, tree } = event;
  if (outcome !== "completed")
    return move(state, { phase: "halted" }, [
      log([state.iteration, "", "", "", "", "", `run ${outcome}`]),
      { type: "status" },
      note(`climb: run ${outcome}; loop stopped`, "warning"),
    ]);
  if (!tree)
    return move(state, { phase: "halted" }, [
      { type: "status" },
      note("climb: cannot read the git tree; loop stopped", "error"),
    ]);
  if (state.awaitingRevert) {
    if (tree !== state.acceptedTree) return idle(state, tree, "unreverted");
    return move(state, { awaitingRevert: false, idle: 0, treeId: tree }, [
      log([state.iteration, "", "", "", "", "", "reverted"]),
      { type: "continue", content: idleMessage("reverted") },
    ]);
  }
  if (tree === state.acceptedTree) return idle(state, tree, "unchanged");
  return { state: { ...state, idle: 0 }, effects: [{ type: "measure" }] };
}

function measured(state, event) {
  const { obs, hypothesis, tree } = event;
  const decision = decideClimb(state, obs);
  const finite = Number.isFinite(decision.m);
  const keep = decision.verdict.keep;
  const best = keep ? { median: decision.m, min: decision.lo, max: decision.hi } : state.best;
  const row = log([
    decision.iteration,
    hypothesis,
    formatRange(state.best),
    finite ? decision.m : "",
    finite ? `[${decision.lo}, ${decision.hi}]` : "",
    decision.verdict.why.startsWith("gate") ? decision.verdict.why : "pass",
    `${keep ? "kept" : "rejected"}: ${decision.verdict.why} (tree ${tree.slice(0, 12)})`,
  ]);
  const patch = {
    iteration: decision.iteration,
    kept: decision.kept,
    best,
    treeId: tree,
    acceptedTree: keep ? tree : state.acceptedTree,
    awaitingRevert: !keep,
  };
  if (decision.action === "done")
    return move(state, { ...patch, phase: "done" }, [
      row,
      { type: "status" },
      note(
        `climb: target ${state.target} reached, best ${formatRange(best)} after ${decision.iteration} attempt(s), ${decision.kept} kept`,
      ),
    ]);
  if (decision.action === "cap")
    return move(state, { ...patch, phase: "capped" }, [
      row,
      { type: "status" },
      note(
        `climb: cap ${state.max} reached, best ${formatRange(best)}, ${decision.kept} kept${keep ? "" : "; the last attempt was rejected, revert it"}`,
        "warning",
      ),
    ]);
  return move(state, patch, [
    row,
    { type: "status", text: `climb ${decision.iteration}/${state.max} best ${best.median}` },
    { type: "continue", content: attemptMessage(state, decision) },
  ]);
}

const RESUMABLE = new Set(["running", "paused", "halted"]);

/** Whether a plan with this status can be picked up by /climb resume. */
export function canResume(status) {
  return RESUMABLE.has(status);
}

/** A loop rebuilt from a plan file. `idle` starts again at zero. */
function loopOf(plan, tree) {
  return {
    ...plan.args,
    phase: "running",
    baseline: plan.baseline,
    best: plan.best,
    iteration: plan.iteration,
    kept: plan.kept,
    idle: 0,
    awaitingRevert: Boolean(plan.awaitingRevert) && tree !== plan.acceptedTree,
    acceptedTree: plan.acceptedTree,
    treeId: tree,
    logPath: plan.logPath,
    planPath: planPathFor(plan.logPath),
    startedAt: plan.startedAt,
  };
}

function resume(state, event) {
  const { plan, tree } = event;
  const refuse = (title) => ({ state, effects: [note(title, "error")] });
  if (state?.phase === "running" || event.otherActive)
    return refuse("climb: a loop is already running; stop it first");
  if (!canResume(plan.status))
    return refuse(`climb: the last run is ${plan.status}; start a new one`);
  if (!tree) return refuse("climb: cannot read the git tree; nothing resumed");
  if (tree !== plan.treeId && tree !== plan.acceptedTree)
    return refuse(
      `climb: the working tree changed since the run stopped (now ${tree.slice(0, 12)}, run left it at ${plan.treeId.slice(0, 12)}); put it back, or start a new /climb`,
    );
  const loop = loopOf(plan, tree);
  return move(loop, {}, [
    log([loop.iteration, "", "", "", "", "", `resumed (tree ${tree.slice(0, 12)})`]),
    { type: "status", text: `climb ${loop.iteration}/${loop.max} best ${loop.best.median}` },
    { type: "kickoff", content: resumeMessage(loop) },
  ]);
}

/** Leave the running phase for `phase`, recording why in the log. */
function leave(state, phase, row, extra = []) {
  if (state?.phase !== "running") return { state, effects: [note("climb: no loop running")] };
  return move(state, { phase }, [
    log([state.iteration, "", "", "", "", "", row]),
    { type: "status" },
    ...extra,
  ]);
}

/** One transition. Unknown events, and events a phase has no meaning for, change nothing. */
export function step(state, event) {
  switch (event.type) {
    case "start":
      return start(state, event);
    case "settled":
      return state?.phase === "running" ? settled(state, event) : { state, effects: [] };
    case "measured":
      return state?.phase === "running" ? measured(state, event) : { state, effects: [] };
    case "pause": {
      const next = event.tree ? { ...state, treeId: event.tree } : state;
      return leave(state?.phase === "running" ? next : state, "paused", "paused by user", [
        note("climb: paused; /climb resume continues it"),
      ]);
    }
    case "stop":
      return leave(state, "stopped", "stopped by user", [note("climb: stopped")]);
    case "session_reset":
      return state?.phase === "running"
        ? leave(state, "paused", "paused: session restarted")
        : { state, effects: [] };
    case "compacted":
      return state?.phase === "running"
        ? { state, effects: [{ type: "remind", content: compactionReminder(state) }] }
        : { state, effects: [] };
    case "resume":
      return resume(state, event);
    default:
      return { state, effects: [] };
  }
}
