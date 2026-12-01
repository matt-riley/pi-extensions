import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { latestPlanPath, planPathFor, readPlan, writePlan } from "../run-plan.mjs";

const PLAN = {
  version: 1,
  status: "running",
  args: {
    metric: "node bench.mjs",
    gate: "npm test",
    target: 25,
    direction: "lower",
    max: 20,
    min: 1,
    runs: 3,
    task: "speed up parsing",
  },
  baseline: { median: 41, min: 40, max: 42 },
  best: { median: 31, min: 30, max: 32 },
  iteration: 1,
  kept: 1,
  awaitingRevert: false,
  acceptedTree: "t1",
  treeId: "t1",
  logPath: "/x/.pi/runs/climb-a.tsv",
  startedAt: "2026-12-01T10:00:00.000Z",
};

function runsDir(t) {
  const cwd = mkdtempSync(join(tmpdir(), "run-plan-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "runs");
  mkdirSync(dir, { recursive: true });
  return { cwd, dir };
}

test("the plan sits beside the TSV log, named after it", () => {
  assert.equal(
    planPathFor("/w/.pi/runs/climb-2026-12-01T10-00-00-000Z.tsv"),
    "/w/.pi/runs/climb-2026-12-01T10-00-00-000Z.plan.json",
  );
});

test("a written plan reads back whole, stamped with the time, with no temp file left", (t) => {
  const { dir } = runsDir(t);
  const path = join(dir, "climb-a.plan.json");
  writePlan(path, PLAN);
  const read = readPlan(path);
  assert.equal(read.ok, true);
  assert.deepEqual({ ...read.plan, updatedAt: undefined }, { ...PLAN, updatedAt: undefined });
  assert.match(read.plan.updatedAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(readdirSync(dir), ["climb-a.plan.json"]);
});

test("a missing, corrupt or foreign plan is refused with a reason, not thrown", (t) => {
  const { dir } = runsDir(t);
  const at = (name, text) => {
    const path = join(dir, name);
    if (text !== undefined) writeFileSync(path, text);
    return readPlan(path);
  };
  assert.match(at("none.plan.json").why, /cannot read the run plan/);
  assert.match(at("bad.plan.json", "{not json").why, /not valid JSON/);
  assert.match(at("v2.plan.json", JSON.stringify({ ...PLAN, version: 2 })).why, /version/);
  assert.match(
    at("part.plan.json", JSON.stringify({ ...PLAN, args: undefined })).why,
    /missing args/,
  );
  assert.match(
    at("tree.plan.json", JSON.stringify({ ...PLAN, treeId: undefined })).why,
    /missing treeId/,
  );
  assert.match(
    at("status.plan.json", JSON.stringify({ ...PLAN, status: "sideways" })).why,
    /status/,
  );
});

test("the latest plan is the newest climb plan in the runs directory", (t) => {
  const { cwd, dir } = runsDir(t);
  assert.equal(latestPlanPath(cwd), undefined);
  for (const name of [
    "climb-2026-12-01T09-00-00-000Z.plan.json",
    "climb-2026-12-01T11-00-00-000Z.plan.json",
    "climb-2026-12-01T12-00-00-000Z.tsv",
    "until-2026-12-01T13-00-00-000Z.tsv",
    "climb-2026-12-01T14-00-00-000Z.plan.json.tmp",
  ])
    writeFileSync(join(dir, name), "x");
  assert.equal(latestPlanPath(cwd), join(dir, "climb-2026-12-01T11-00-00-000Z.plan.json"));
  assert.equal(latestPlanPath(join(cwd, "elsewhere")), undefined);
});
