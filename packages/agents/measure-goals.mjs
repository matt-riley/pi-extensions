// measure-goals.mjs — run each goal's measure.command once using the shared
// counter contract (shared/measure.mjs) and check background-job evidence
// (shared/job-evidence.mjs). Fails closed to "cant-tell".

import { execFile } from "node:child_process";

import { completedJobCheck } from "../../shared/job-evidence.mjs";
import { parseCounters } from "../../shared/measure.mjs";

const DEFAULT_TIMEOUT_MS = 60_000;

function defaultRunCommand(command, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    execFile(
      "sh",
      ["-c", command],
      { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          return;
        }
        const exitCode = typeof error.code === "number" ? error.code : 1;
        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? error.message ?? ""),
        });
      },
    );
  });
}

function meetsBar(value, direction, bar) {
  return direction === "lower" ? value <= bar : value >= bar;
}

/**
 * Run one goal's measure.command once and evaluate its counter output against the bar.
 * Returns { id, goal, status: "pass" | "fail" | "cant-tell", value?, bar, unit, direction, reason? }.
 */
export async function measureGoalOnce(
  goal,
  { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, runCommand } = {},
) {
  const exec = runCommand ?? defaultRunCommand;
  const { command, direction, bar, unit, expectedWork } = goal.measure;

  let res;
  try {
    res = await exec(command, { cwd, timeoutMs });
  } catch (error) {
    return {
      id: goal.id,
      goal: goal.goal,
      status: "cant-tell",
      bar,
      unit,
      direction,
      reason: `command error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (res.exitCode !== 0) {
    const detail = res.stderr?.trim() || `exit code ${res.exitCode}`;
    return {
      id: goal.id,
      goal: goal.goal,
      status: "cant-tell",
      bar,
      unit,
      direction,
      reason: `measurement command failed (${detail})`,
    };
  }

  let sample;
  try {
    sample = parseCounters(res.stdout, expectedWork);
  } catch (error) {
    return {
      id: goal.id,
      goal: goal.goal,
      status: "cant-tell",
      bar,
      unit,
      direction,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  if (typeof sample.value !== "number" || !Number.isFinite(sample.value)) {
    return {
      id: goal.id,
      goal: goal.goal,
      status: "cant-tell",
      bar,
      unit,
      direction,
      reason: "Measurement JSON must include a finite numeric value.",
    };
  }

  const passed = meetsBar(sample.value, direction, bar);
  return {
    id: goal.id,
    goal: goal.goal,
    status: passed ? "pass" : "fail",
    value: sample.value,
    completed: sample.completed,
    bar,
    unit,
    direction,
  };
}

/** Run every goal's measurement command once in order. */
export async function measureGoals(goals, options = {}) {
  const results = [];
  for (const goal of goals) {
    results.push(await measureGoalOnce(goal, options));
  }
  return results;
}

/** Format measurement results for /project-goals measure. */
export function formatMeasureReport(results) {
  const lines = ["Project goals measurement:"];
  for (const r of results) {
    const op = r.direction === "lower" ? "<=" : ">=";
    if (r.status === "cant-tell") {
      lines.push(`- ${r.id}: can't tell (${r.reason})`);
    } else {
      lines.push(
        `- ${r.id}: ${r.status.toUpperCase()} — ${r.value} ${r.unit} (bar ${op} ${r.bar} ${r.unit})`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * Validate background-job evidence using done-gate's exact contract (shared/job-evidence.mjs).
 * Counts only when the job completed untouched on the current cwd and revision.
 */
export function evaluateJobEvidence(event, cwd, currentRevision) {
  const checked = completedJobCheck(event, cwd, currentRevision);
  if (!checked) {
    return {
      accepted: false,
      reason:
        "Background job evidence rejected: job did not complete untouched on current revision.",
    };
  }
  if (checked.isError) {
    return {
      accepted: false,
      reason: "Background job exited with a non-zero status.",
      job: checked,
    };
  }
  return { accepted: true, job: checked };
}
