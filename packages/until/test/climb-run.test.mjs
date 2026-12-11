import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installClimb } from "../climb-run.mjs";
import { isClimbAwaitingRevert, isLoopActive } from "../../../shared/mode-flags.mjs";
import { workingTreeId } from "../tree.mjs";

const metric = (value) => ({ code: 0, stdout: JSON.stringify({ value, completed: 1, cached: 0 }) });

function harness(t, { metrics, gates = [], trees, cwd: given, hold, otherActive = false }) {
  const cwd = given ?? mkdtempSync(join(tmpdir(), "climb-run-"));
  if (!given) t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const handlers = {};
  const commands = {};
  const sent = [];
  const notes = [];
  const pi = {
    on: (name, fn) => {
      handlers[name] = fn;
    },
    registerCommand: (name, def) => {
      commands[name] = def;
    },
    exec: async (_sh, [, cmd]) => {
      if (cmd !== "GATE") await hold?.();
      return cmd === "GATE" ? (gates.shift() ?? { code: 0 }) : metrics.shift();
    },
    sendUserMessage: async (text, opts) => sent.push({ text, opts }),
  };
  installClimb(pi, { treeId: async () => trees.shift(), isOtherLoopActive: () => otherActive });
  const ctx = {
    cwd,
    ui: { notify: (title, level) => notes.push({ title, level }), setStatus() {} },
  };
  const settle = () => handlers.agent_before_settle({ outcome: "completed", entries: [] }, ctx);
  const say = (text) =>
    handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text }] } });
  const start = (args) => commands.climb.handler(args, ctx);
  const logRows = () => {
    const dir = join(cwd, ".pi", "runs");
    const file = readdirSync(dir).find((f) => f.startsWith("climb-") && f.endsWith(".tsv"));
    return readFileSync(join(dir, file), "utf8").trim().split("\n");
  };
  const run = (args) => commands.climb.handler(args, ctx);
  const planFile = () => {
    const dir = join(cwd, ".pi", "runs");
    return join(
      dir,
      readdirSync(dir).find((f) => f.endsWith(".plan.json")),
    );
  };
  const plan = () => JSON.parse(readFileSync(planFile(), "utf8"));
  return {
    cwd,
    sent,
    notes,
    settle,
    say,
    start,
    run,
    logRows,
    handlers,
    ctx,
    plan,
    planFile,
    runIn: (args, dir) => commands.climb.handler(args, { ...ctx, cwd: dir }),
  };
}

test("baseline first, then keep, reject, require the revert, and reach the target", async (t) => {
  const h = harness(t, {
    metrics: [
      ...[40, 41, 42].map(metric), // baseline
      ...[30, 31, 32].map(metric), // kept
      ...[29, 31, 33].map(metric), // rejected: overlaps
      ...[10, 11, 12].map(metric), // kept, reaches the target
    ],
    trees: ["t0", "t1", "t2", "t9", "t1", "t3"],
  });
  await h.start("--target 20 --gate GATE METRIC");
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].opts.deliverAs, "followUp");
  assert.match(h.sent[0].text, /Baseline: 41 \[40, 42\]/);
  assert.ok(existsSync(join(h.cwd, ".pi", "runs", ".gitignore")));

  h.say("Hypothesis: memoise the parser");
  const kept = await h.settle();
  assert.equal(kept.continue, true);
  assert.match(kept.entries[0].content, /^\/climb attempt 1\/20: kept \(median 41 -> 31\)/);

  const rejected = await h.settle();
  assert.match(rejected.entries[0].content, /rejected \(ranges overlap the best accepted run\)/);

  const unreverted = await h.settle(); // tree t9 is neither the attempt nor the accepted state
  assert.match(unreverted.entries[0].content, /does not match the last accepted state/);
  const reverted = await h.settle(); // back to t1
  assert.match(reverted.entries[0].content, /revert confirmed/);

  assert.equal(await h.settle(), undefined); // done
  assert.match(
    h.notes.at(-1).title,
    /^climb: target 20 reached, best 11 \[10, 12\] after 3 attempt\(s\), 2 kept$/,
  );

  const rows = h.logRows();
  assert.equal(rows[0], "ts\titeration\thypothesis\tbefore\tafter\trange\tgate\tverdict");
  assert.equal(rows[1].split("\t")[2], "baseline");
  assert.equal(rows[2].split("\t")[2], "memoise the parser");
  assert.match(rows[2], /\tkept: median 41 -> 31 \(tree t1\)$/);
  assert.equal(rows.length, 1 + 1 + 3 + 2); // header, baseline, three attempts, two revert checks
});

test("a red gate on the untouched tree starts nothing", async (t) => {
  const h = harness(t, { metrics: [], gates: [{ code: 1 }], trees: ["t0"] });
  await h.start("--target 20 --gate GATE METRIC");
  assert.equal(h.sent.length, 0);
  assert.match(h.notes.at(-1).title, /gate exits 1 on the untouched tree/);
});

test("a settle with no change counts no attempt and halts after three", async (t) => {
  const h = harness(t, { metrics: [40, 41, 42].map(metric), trees: ["t0", "t0", "t0", "t0"] });
  await h.start("--target 20 --gate GATE METRIC");
  assert.match((await h.settle()).entries[0].content, /nothing changed/);
  await h.settle();
  assert.equal(await h.settle(), undefined);
  assert.match(h.notes.at(-1).title, /no attempt counted/);
});

test("a same-size edit sharing the index entry's mtime is still seen", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "climb-racy-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", [
      "-C",
      cwd,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ]).toString();
  const stamp = new Date("2020-01-01T00:00:00Z");
  git("init", "-q");
  writeFileSync(join(cwd, "a.txt"), "one");
  utimesSync(join(cwd, "a.txt"), stamp, stamp);
  git("add", ".");
  // The entry and the index file now share one timestamp tick. A copied index
  // stamped with the current time is newer than every entry, so git would trust
  // the stat cache and miss the same-size edit below.
  utimesSync(join(cwd, ".git", "index"), stamp, stamp);
  writeFileSync(join(cwd, "a.txt"), "two");
  utimesSync(join(cwd, "a.txt"), stamp, stamp);

  // The tree of the edited content, built independently of workingTreeId.
  const blob = execFileSync("git", ["-C", cwd, "hash-object", "-w", "--stdin"], {
    input: "two",
  }).toString();
  const expected = execFileSync("git", ["-C", cwd, "mktree"], {
    input: `100644 blob ${blob.trim()}\ta.txt\n`,
  }).toString();

  assert.equal(await workingTreeId(cwd), expected.trim(), "the edit is not the old content");
});

test("the tree id ignores commits and the run logs, and sees a new file", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "climb-tree-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", [
      "-C",
      cwd,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ]);
  git("init", "-q");
  writeFileSync(join(cwd, "a.txt"), "one");
  git("add", ".");
  git("commit", "-qm", "base");
  writeFileSync(join(cwd, "a.txt"), "two");
  const edited = await workingTreeId(cwd);
  git("commit", "-qam", "accept");
  assert.equal(await workingTreeId(cwd), edited);
  mkdirSync(join(cwd, ".pi", "runs"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "runs", ".gitignore"), "*\n");
  writeFileSync(join(cwd, ".pi", "runs", "climb-x.tsv"), "row\n");
  assert.equal(await workingTreeId(cwd), edited);
  writeFileSync(join(cwd, "b.txt"), "new");
  assert.notEqual(await workingTreeId(cwd), edited);
  assert.equal(git("status", "--porcelain").toString(), "?? b.txt\n");
  assert.equal(await workingTreeId(tmpdir()), null);
});

const baseline = [40, 41, 42].map(metric);
const better = [30, 31, 32].map(metric);

test("the plan file sits beside the log, holds the run, and is updated after each attempt", async (t) => {
  const h = harness(t, { metrics: [...baseline, ...better], trees: ["t0", "t1"] });
  await h.start("--target 20 --gate GATE METRIC -- speed up parsing");
  assert.match(h.planFile(), /climb-.*\.plan\.json$/);
  assert.deepEqual(h.plan().args, {
    metric: "METRIC",
    gate: "GATE",
    target: 20,
    direction: "lower",
    max: 20,
    min: 1,
    runs: 3,
    task: "speed up parsing",
  });
  assert.equal(h.plan().status, "running");
  assert.equal(h.plan().iteration, 0);
  assert.deepEqual(h.plan().baseline, { median: 41, min: 40, max: 42 });
  assert.equal(h.plan().treeId, "t0");
  assert.equal(h.plan().logPath, h.planFile().replace(".plan.json", ".tsv"));

  await h.settle();
  assert.equal(h.plan().iteration, 1);
  assert.equal(h.plan().kept, 1);
  assert.deepEqual(h.plan().best, { median: 31, min: 30, max: 32 });
  assert.equal(h.plan().treeId, "t1");
});

test("pause stops the loop at once; resume continues from the saved attempt and best", async (t) => {
  const h = harness(t, {
    metrics: [...baseline, ...better, ...[10, 11, 12].map(metric)],
    trees: ["t0", "t1", "t1", "t1", "t2"],
  });
  await h.start("--target 20 --gate GATE METRIC");
  await h.settle();
  await h.run("pause");
  assert.equal(h.plan().status, "paused");
  assert.match(h.notes.at(-1).title, /paused/);
  assert.equal(await h.settle(), undefined, "a paused loop does not continue");

  await h.run("resume");
  assert.equal(h.plan().status, "running");
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].text, /resumed at attempt 1\/20: best 31 \[30, 32\]/);
  assert.equal(h.sent[1].opts.deliverAs, "followUp");

  await h.settle();
  assert.equal(h.plan().status, "done");
  assert.equal(h.plan().iteration, 2);
  assert.equal(h.plan().kept, 2);
  assert.match(h.notes.at(-1).title, /after 2 attempt\(s\), 2 kept/);
  assert.equal(h.logRows().length, 6); // header, baseline, attempt, paused, resumed, attempt
});

test("a new session parks a live loop as paused and never restarts it; resume is explicit", async (t) => {
  const h = harness(t, {
    metrics: [...baseline, ...better, ...[10, 11, 12].map(metric)],
    trees: ["t0", "t1", "t1", "t2"],
  });
  await h.start("--target 20 --gate GATE METRIC");
  await h.settle();
  await h.handlers.session_start({ reason: "new" }, h.ctx);
  assert.equal(h.plan().status, "paused");
  assert.equal(await h.settle(), undefined);
  assert.equal(h.sent.length, 1, "nothing was sent on its own");

  await h.run("resume");
  assert.equal(h.sent.length, 2);
  await h.settle();
  assert.equal(h.plan().status, "done");
});

test("after a crash the plan still says running, nothing restarts, and resume picks it up", async (t) => {
  const first = harness(t, { metrics: [...baseline, ...better], trees: ["t0", "t1"] });
  await first.start("--target 20 --gate GATE METRIC");
  await first.settle();
  assert.equal(first.plan().status, "running"); // the process dies here

  const second = harness(t, {
    cwd: first.cwd,
    metrics: [10, 11, 12].map(metric),
    trees: ["t1", "t2"],
  });
  await second.handlers.session_start({ reason: "startup" }, second.ctx);
  assert.equal(await second.settle(), undefined, "a restarted process runs no loop by itself");
  assert.equal(second.sent.length, 0);

  await second.run("resume");
  assert.match(second.sent[0].text, /resumed at attempt 1\/20: best 31 \[30, 32\]/);
  await second.settle();
  assert.match(second.notes.at(-1).title, /target 20 reached/);
  assert.equal(second.plan().status, "done");
});

test("resume refuses a tree that changed since the run stopped, and a missing or finished plan", async (t) => {
  const h = harness(t, {
    metrics: [...baseline, ...better],
    trees: ["t0", "t1", "t1", "elsewhere"],
  });
  await h.run("resume");
  assert.match(h.notes.at(-1).title, /no run plan/);

  await h.start("--target 20 --gate GATE METRIC");
  await h.settle();
  await h.run("pause");
  await h.run("resume");
  assert.match(h.notes.at(-1).title, /the working tree changed since the run stopped/);
  assert.equal(h.notes.at(-1).level, "error");
  assert.equal(h.sent.length, 1);
  assert.equal(h.plan().status, "paused");
});

test("after a compaction the next message to the agent points at the plan file, once", async (t) => {
  const h = harness(t, {
    metrics: [...baseline, ...better, ...[39, 41, 43].map(metric)],
    trees: ["t0", "t1", "t2"],
  });
  await h.start("--target 20 --gate GATE METRIC");
  await h.handlers.session_compact({ compactionEntry: {}, fromExtension: true }, h.ctx);
  const first = await h.settle();
  const content = first.entries.at(-1).content;
  assert.ok(content.startsWith("/climb is still running: attempt 0/20"));
  assert.ok(content.includes(h.planFile()));
  assert.match(content, /\/climb attempt 1\/20: kept/);
  const second = await h.settle();
  assert.doesNotMatch(second.entries.at(-1).content, /is still running/);
});

/** A session whose branch the test can add compaction entries to, as Pi's own turn-boundary compaction does. */
function withBranch(h) {
  const branch = [{ type: "message", id: "m1" }];
  h.ctx.sessionManager = { getBranch: () => [...branch] };
  return (id) => branch.push({ type: "compaction", id, summary: "s" });
}

const reminders = (message) =>
  (message.entries.at(-1).content.match(/is still running/g) ?? []).length;

test("a compaction that never fires session_compact is still noticed before the next attempt", async (t) => {
  const h = harness(t, {
    metrics: [...baseline, ...better, ...[39, 41, 43].map(metric)],
    trees: ["t0", "t1", "t2"],
  });
  const compact = withBranch(h);
  await h.start("--target 20 --gate GATE METRIC");
  compact("c1"); // safe-compact's turn-boundary route appends the entry and emits no session_compact
  const first = await h.settle();
  const content = first.entries.at(-1).content;
  assert.ok(content.startsWith("/climb is still running: attempt 0/20"));
  assert.ok(content.includes(h.planFile()));
  assert.match(content, /\/climb attempt 1\/20: kept/);
  assert.equal(reminders(await h.settle()), 0);
});

test("a compaction both routes report is reminded once, whichever route is first", async (t) => {
  const h = harness(t, {
    metrics: [...baseline, ...better, ...[39, 41, 43].map(metric), ...[38, 40, 42].map(metric)],
    trees: ["t0", "t1", "t2", "t3"],
  });
  const compact = withBranch(h);
  await h.start("--target 20 --gate GATE METRIC");

  compact("c1");
  await h.handlers.session_compact({ compactionEntry: { id: "c1" } }, h.ctx);
  assert.equal(reminders(await h.settle()), 1); // event first, then the branch scan: same entry

  compact("c2");
  assert.equal(reminders(await h.settle()), 1); // the scan first...
  await h.handlers.session_compact({ compactionEntry: { id: "c2" } }, h.ctx); // ...then the event
  assert.equal(reminders(await h.settle()), 0);
});

test("a compaction already in the session when the loop starts is not reminded", async (t) => {
  const h = harness(t, {
    metrics: [...baseline, ...better, ...[39, 41, 43].map(metric)],
    trees: ["t0", "t1", "t2"],
  });
  const compact = withBranch(h);
  compact("old");
  await h.start("--target 20 --gate GATE METRIC");
  assert.equal(reminders(await h.settle()), 0);
  compact("new");
  assert.equal(reminders(await h.settle()), 1);
});

test("a compaction with no loop running adds nothing", async (t) => {
  const h = harness(t, { metrics: [40, 41, 42].map(metric), trees: ["t0"] });
  await h.handlers.session_compact({}, h.ctx);
  await h.start("--target 20 --gate GATE METRIC");
  assert.doesNotMatch(h.sent[0].text, /is still running/);
});

test("pausing while a measurement is in flight discards that measurement", async (t) => {
  let release;
  let gateOpen = false;
  const held = new Promise((resolve) => (release = resolve));
  const h = harness(t, {
    metrics: [...baseline, ...better],
    trees: ["t0", "t1", "t1"],
    hold: () => (gateOpen ? held : undefined),
  });
  await h.start("--target 20 --gate GATE METRIC");
  gateOpen = true;
  const settling = h.settle();
  await new Promise((resolve) => setImmediate(resolve));
  await h.run("pause");
  release();
  assert.equal(await settling, undefined, "the late result sends nothing");
  assert.equal(h.plan().status, "paused");
  assert.equal(h.plan().iteration, 0, "and counts no attempt");
  assert.equal(h.logRows().length, 3); // header, baseline, paused
});

test("status shows a run that can be resumed when no loop is running", async (t) => {
  const h = harness(t, { metrics: [...baseline, ...better], trees: ["t0", "t1", "t1"] });
  await h.run("");
  assert.equal(h.notes.at(-1).title, "climb: no loop running");
  await h.start("--target 20 --gate GATE METRIC");
  await h.settle();
  await h.run("pause");
  await h.run("");
  assert.match(
    h.notes.at(-1).title,
    /^climb: no loop running; a paused run is at attempt 1\/20, best 31 \[30, 32\]/,
  );
  assert.match(h.notes.at(-1).title, /\/climb resume continues it/);
});

test("a plan that cannot be written warns once and does not stop the loop", async (t) => {
  const h = harness(t, {
    metrics: [...baseline, ...better, ...[39, 41, 43].map(metric)],
    trees: ["t0", "t1", "t2"],
  });
  await h.start("--target 20 --gate GATE METRIC");
  const path = h.planFile();
  rmSync(path);
  mkdirSync(join(path, "blocked"), { recursive: true });
  assert.equal((await h.settle()).continue, true);
  assert.equal((await h.settle()).continue, true);
  const warnings = h.notes.filter((n) => /cannot update the run plan/.test(n.title));
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].level, "warning");
});

test("resume is refused while /until is running, leaving the plan untouched", async (t) => {
  const first = harness(t, { metrics: [40, 41, 42].map(metric), trees: ["t0", "t0"] });
  await first.start("--target 20 --gate GATE METRIC");
  await first.run("pause");
  const second = harness(t, { cwd: first.cwd, metrics: [], trees: ["t0"], otherActive: true });
  await second.run("resume");
  assert.match(second.notes.at(-1).title, /a loop is already running/);
  assert.equal(second.sent.length, 0);
  assert.equal(second.plan().status, "paused");
});

test("the shared loop and revert flags follow the loop through reject, revert, pause and done", async (t) => {
  const h = harness(t, {
    metrics: [
      ...[40, 41, 42].map(metric), // baseline
      ...[30, 31, 32].map(metric), // kept
      ...[29, 31, 33].map(metric), // rejected: overlaps
      ...[10, 11, 12].map(metric), // kept, reaches the target
    ],
    // start, kept, rejected, reverted, pause, resume, done
    trees: ["t0", "t1", "t2", "t1", "t1", "t1", "t3"],
  });
  assert.equal(isLoopActive(), false);
  await h.start("--target 20 --gate GATE METRIC");
  assert.equal(isLoopActive(), true);
  await h.settle(); // kept
  assert.equal(isClimbAwaitingRevert(), false);
  await h.settle(); // rejected
  assert.equal(isClimbAwaitingRevert(), true);
  await h.settle(); // reverted
  assert.equal(isClimbAwaitingRevert(), false);
  await h.run("pause");
  assert.equal(isLoopActive(), false);
  await h.run("resume");
  assert.equal(isLoopActive(), true);
  await h.settle(); // done
  assert.equal(isLoopActive(), false);
  assert.equal(isClimbAwaitingRevert(), false);
});

// A failed plan save leaves the old plan on disk. It must never bring back a run that ended.
const blockPlanWrites = (h) => mkdirSync(`${h.planFile()}.tmp`);

test("a stop whose plan save failed still ends the run: resume refuses it", async (t) => {
  const h = harness(t, { metrics: baseline, trees: ["t0", "t0"] });
  await h.start("--target 20 --gate GATE METRIC");
  blockPlanWrites(h);
  await h.run("stop");
  assert.equal(h.plan().status, "running", "the failed save left the old plan on disk");
  assert.ok(h.notes.some((n) => n.title === "climb: stopped"));
  assert.match(h.notes.at(-1).title, /cannot update the run plan, resume may be stale/);

  await h.run("resume");
  assert.match(h.notes.at(-1).title, /the last run is stopped; start a new one/);
  assert.equal(h.notes.at(-1).level, "error");
  assert.equal(h.sent.length, 1, "no resume message was sent");
});

test("a capped run whose plan saves failed cannot be resumed into a 4th attempt", async (t) => {
  const h = harness(t, {
    metrics: [baseline, [30, 31, 32], [20, 21, 22], [10, 11, 12], [6, 7, 8]].flatMap((row) =>
      Array.isArray(row) ? row.map(metric) : row,
    ),
    trees: ["t0", "t1", "t2", "t3", "t1", "t4"],
  });
  await h.start("--max 3 --target 5 --gate GATE METRIC");
  await h.settle(); // attempt 1: saved
  blockPlanWrites(h); // the saves for attempts 2 and 3 fail
  await h.settle();
  assert.equal(await h.settle(), undefined, "attempt 3 reaches the cap");
  assert.match(h.notes.at(-1).title, /^climb: cap 3 reached/);
  assert.equal(h.plan().iteration, 1, "the plan on disk is stale");

  await h.run("resume");
  assert.match(h.notes.at(-1).title, /the last run is capped; start a new one/);
  assert.equal(await h.settle(), undefined, "no loop is running, so no 4th attempt is measured");
  assert.equal(h.sent.length, 1, "no resume message was sent");
});

const newDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "climb-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("a failed first save, with no plan file on disk, still lets resume see the stop", async (t) => {
  const h = harness(t, { metrics: [40, 41, 42].map(metric), trees: ["t0", "t0"] });
  const fs = (await import("node:fs")).default;
  const real = fs.writeFileSync;
  fs.writeFileSync = (path, ...rest) => {
    if (String(path).endsWith(".plan.json.tmp")) throw new Error("EACCES: plan writes blocked");
    return real(path, ...rest);
  };
  const { syncBuiltinESMExports } = await import("node:module");
  syncBuiltinESMExports();
  t.after(() => {
    fs.writeFileSync = real;
    syncBuiltinESMExports();
  });
  await h.start("--target 20 --gate GATE METRIC");
  const plans = readdirSync(join(h.cwd, ".pi", "runs")).filter((f) => f.endsWith(".plan.json"));
  assert.deepEqual(plans, [], "the first save failed, so no plan file exists");
  await h.run("stop");
  await h.run("resume");
  assert.match(h.notes.at(-1).title, /the last run is stopped; start a new one/);
  assert.equal(h.sent.length, 1, "no resume message was sent");
});

test("a corrupt plan file does not hide the newer plan whose save failed", async (t) => {
  const h = harness(t, { metrics: [40, 41, 42].map(metric), trees: ["t0", "t0"] });
  await h.start("--target 20 --gate GATE METRIC");
  blockPlanWrites(h);
  await h.run("stop");
  writeFileSync(h.planFile(), "{ not json");
  await h.run("resume");
  assert.match(h.notes.at(-1).title, /the last run is stopped; start a new one/);
  assert.equal(h.sent.length, 1);
});

test("an unsaved plan from one cwd is not used for another cwd", async (t) => {
  const h = harness(t, {
    metrics: [40, 41, 42, 40, 41, 42].map(metric),
    trees: ["u0", "u0", "t0", "u0"],
  });
  const other = newDir(t);
  await h.runIn("--target 20 --gate GATE METRIC", other);
  await h.runIn("pause", other);

  await h.start("--target 20 --gate GATE METRIC");
  blockPlanWrites(h);
  await h.run("stop"); // its save fails, so the unsaved plan is this cwd's stopped run

  const before = h.sent.length;
  await h.runIn("resume", other);
  assert.equal(h.sent.length, before + 1, "the other cwd's paused run resumes");
  assert.ok(!h.notes.some((n) => /the last run is stopped/.test(n.title)));
});

test("the idle status after a stop whose save failed does not offer the run", async (t) => {
  const h = harness(t, { metrics: [40, 41, 42].map(metric), trees: ["t0"] });
  await h.start("--target 20 --gate GATE METRIC");
  blockPlanWrites(h);
  await h.run("stop");
  assert.equal(h.plan().status, "running", "the plan on disk is stale");
  await h.run("");
  assert.equal(h.notes.at(-1).title, "climb: no loop running");
});

test("a save that lands clears the unsaved plan", async (t) => {
  const h = harness(t, {
    metrics: [40, 41, 42, 40, 41, 42].map(metric),
    trees: ["t0", "t0", "u0", "u0", "u0"],
  });
  await h.start("--target 20 --gate GATE METRIC");
  blockPlanWrites(h);
  await h.run("stop");
  rmSync(`${h.planFile()}.tmp`, { recursive: true }); // saves can land again
  await h.start("--target 20 --gate GATE METRIC"); // a new run, saved
  await h.run("pause");
  const before = h.sent.length;
  await h.run("resume");
  assert.equal(h.sent.length, before + 1, "the paused new run resumes; the old stop is forgotten");
  assert.equal(h.plan().status, "running");
});

test("a successful save in another cwd does not forget this cwd's failed stop save", async (t) => {
  const h = harness(t, {
    metrics: [40, 41, 42, 40, 41, 42].map(metric),
    trees: ["t0", "t0", "t0", "t0", "t0", "t0"],
  });
  await h.start("--target 20 --gate GATE METRIC");
  blockPlanWrites(h);
  await h.run("stop"); // cwd A: the stop's save fails, the plan on disk still says running
  assert.equal(h.plan().status, "running");

  const other = newDir(t); // cwd B: starts and pauses, both saves land
  await h.runIn("--target 20 --gate GATE METRIC", other);
  await h.runIn("pause", other);

  await h.run("resume");
  assert.match(h.notes.at(-1).title, /the last run is stopped; start a new one/);
  assert.equal(h.sent.length, 2, "cwd A's stopped run is not resumed (only the two starts sent)");
});
