// run-plan.mjs — the /climb run plan: a small JSON file beside the TSV log that
// holds what a run needs to be picked up again (its arguments, baseline, best
// result and counters). The TSV records what happened; the plan is the state.
// It lives in `.pi/runs/`, so it is git-ignored like the logs.

import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** `<log>.tsv` → `<log>.plan.json`. */
export function planPathFor(logPath) {
  return logPath.replace(/\.tsv$/, ".plan.json");
}

/** Write the plan atomically (temp file, then rename), stamped with the time. Throws when it cannot. */
export function writePlan(path, plan) {
  const temp = `${path}.tmp`;
  writeFileSync(
    temp,
    `${JSON.stringify({ ...plan, updatedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  renameSync(temp, path);
}

const STATUSES = new Set(["running", "paused", "halted", "done", "capped", "stopped"]);
const REQUIRED = [
  "status",
  "args",
  "baseline",
  "best",
  "iteration",
  "kept",
  "acceptedTree",
  "treeId",
  "logPath",
  "startedAt",
];

/** `{ ok: true, plan }`, or `{ ok: false, why }`. */
export function readPlan(path) {
  let plan;
  try {
    plan = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      ok: false,
      why:
        error instanceof SyntaxError
          ? `the run plan is not valid JSON (${path})`
          : `cannot read the run plan (${path})`,
    };
  }
  if (plan?.version !== 1) return { ok: false, why: `unsupported run plan version (${path})` };
  const missing = REQUIRED.find((key) => plan[key] === undefined);
  if (missing) return { ok: false, why: `the run plan is missing ${missing} (${path})` };
  if (!STATUSES.has(plan.status))
    return { ok: false, why: `the run plan has an unknown status "${plan.status}" (${path})` };
  return { ok: true, plan };
}

/** The newest `climb-*.plan.json` under `<cwd>/.pi/runs` (names carry an ISO time), if any. */
export function latestPlanPath(cwd) {
  const dir = join(cwd, ".pi", "runs");
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const newest = names
    .filter((name) => /^climb-.*\.plan\.json$/.test(name))
    .sort()
    .at(-1);
  return newest && join(dir, newest);
}
