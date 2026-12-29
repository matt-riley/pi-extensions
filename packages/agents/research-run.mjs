// research-run.mjs — extension-owned lifecycle driver for /empirical-research.
//
// Drives research-lifecycle.mjs step(state, event), creates and removes throwaway
// git worktrees in code, runs goal measurements and verification gates, tracks
// untouched background-job evidence, and computes the final verdict via
// computeVerdict() through the empirical_research_record tool.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Type } from "typebox";

import { isProjectTrusted, loadPackageSettings } from "../../shared/package-settings.mjs";
import { LOCAL_DESTRUCTIVE } from "../../shared/tool-annotations.mjs";
import { appendDecision, checkEvidence, describeResult } from "../../shared/trail.mjs";
import { injectSubagentContext } from "./child-brief.mjs";
import { handleEvalCommand } from "./research-eval.mjs";
import { loadGoals, loadPrinciples } from "./core-files.mjs";
import { evaluateJobEvidence, measureGoalOnce } from "./measure-goals.mjs";
import { TERMINAL_PHASES, step } from "./research-lifecycle.mjs";
import { buildEmpiricalResearchPrompt } from "./research-prompt.mjs";
import { computeVerdict } from "./verdict.mjs";

function execShell(command, { cwd, timeoutMs = 60_000 } = {}) {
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

function execGit(args, { cwd, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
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

async function defaultCreateWorktree(cwd) {
  const inside = await execGit(["rev-parse", "--is-inside-work-tree"], { cwd });
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return null;
  }
  const dir = path.join(os.tmpdir(), `pi-empirical-research-${randomBytes(6).toString("hex")}`);
  const added = await execGit(["worktree", "add", "--detach", dir, "HEAD"], { cwd });
  if (added.exitCode !== 0) {
    throw new Error(`git worktree add failed: ${added.stderr.trim() || added.exitCode}`);
  }
  return dir;
}

async function defaultRemoveWorktree(cwd, worktree) {
  if (!worktree) return;
  await execGit(["worktree", "remove", "--force", worktree], { cwd });
  await rm(worktree, { recursive: true, force: true }).catch(() => {});
}

function formatVerdictNotice(ask, result) {
  const lines = [
    `empirical-research (${ask}): Verdict: ${result.verdict}`,
    ...(result.reasons ?? []).map((r) => `- ${r}`),
  ];
  return lines.join("\n");
}

function loadAgentsSettings(cwd, ctx) {
  try {
    return { ok: true, settings: loadPackageSettings("agents", { cwd, ctx }) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Install /empirical-research, empirical_research_record tool, and cleanup hooks.
 * Optional hooks/overrides in `deps` allow deterministic unit and e2e testing.
 */
export function installEmpiricalResearch(pi, deps = {}) {
  const createWorktree = deps.createWorktree ?? defaultCreateWorktree;
  const removeWorktree = deps.removeWorktree ?? defaultRemoveWorktree;
  const runCommand = deps.runCommand ?? execShell;

  let active = null;
  let trailStarted = false;

  function isTrailLoaded() {
    if (typeof deps.isTrailLoaded === "function") return Boolean(deps.isTrailLoaded());
    let list = [];
    if (typeof pi.getActiveTools === "function") list = pi.getActiveTools();
    else if (typeof pi.getAllTools === "function") list = pi.getAllTools();
    return Array.isArray(list)
      ? list.some((t) => (typeof t === "string" ? t : t?.name) === "decision_log")
      : false;
  }

  async function applyEffects(effects, cwd) {
    for (const eff of effects) {
      if (eff.type === "cleanup_worktree" && eff.worktree) {
        try {
          await removeWorktree(cwd, eff.worktree);
        } catch {
          // Best-effort cleanup; state still moves to cleaned so no loop stalls.
        }
        if (active?.state?.phase === "cleaning") {
          const cleaned = step(active.state, { type: "worktree_cleaned" });
          active.state = cleaned.state;
        }
      }
    }
  }

  async function interruptActive(reason, ctx, { notifyCantTell = false } = {}) {
    if (!active) return;
    const run = active;
    const next = step(run.state, { type: "interrupt", reason });
    run.state = next.state;
    await applyEffects(next.effects, run.cwd);
    active = null;
    if (notifyCantTell) {
      ctx?.ui?.notify?.(`empirical-research: can't tell — ${reason}`, "warning");
    }
  }

  pi.on("tool_call", (event) => {
    if (!active) return;
    if (event?.toolName !== "subagent") return;
    if (!event.input || typeof event.input.task !== "string") return;
    event.input.task = injectSubagentContext(event.input.task, {
      principles: active.principlesResult.principles,
      goals: active.goalsResult.goals,
    });
  });

  pi.on("tool_result", (event, ctx) => {
    if (!active) return;
    if (event?.toolName !== "terminal_read") return;
    const cwd = ctx?.cwd ?? active.cwd;
    const currentRevision = event?.details?.job?.after;
    const ev = evaluateJobEvidence(event, cwd, currentRevision);
    active.jobEvidence = ev;
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!active) return;
    if (event?.outcome && event.outcome !== "completed") {
      await interruptActive(`run interrupted (${event.outcome})`, ctx, { notifyCantTell: true });
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (!active) return;
    await interruptActive("turn ended without recorded results", ctx, { notifyCantTell: true });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    await interruptActive("session shutdown", ctx);
  });

  pi.on("session_start", async (_event, ctx) => {
    trailStarted = false;
    await interruptActive("new session started", ctx);
  });

  pi.registerTool({
    name: "empirical_research_record",
    label: "Empirical research record",
    exposure: "deferred",
    annotations: LOCAL_DESTRUCTIVE,
    description:
      "Record per-id principle/goal checks and experiment results for the active /empirical-research run. " +
      "The extension runs requested goal measurements and verification gates, computes the fail-closed verdict " +
      "in code, and cleans up the throwaway worktree.",
    parameters: Type.Object({
      principleChecks: Type.Array(
        Type.Object({
          id: Type.String({ minLength: 1 }),
          status: Type.Union([
            Type.Literal("supports"),
            Type.Literal("conflicts"),
            Type.Literal("not-relevant"),
          ]),
          reason: Type.Optional(Type.String()),
        }),
      ),
      goalChecks: Type.Array(
        Type.Object({
          id: Type.String({ minLength: 1 }),
          status: Type.Union([
            Type.Literal("supports"),
            Type.Literal("conflicts"),
            Type.Literal("not-relevant"),
          ]),
          reason: Type.Optional(Type.String()),
        }),
      ),
      experiment: Type.Object({
        ran: Type.Boolean(),
        gatePassed: Type.Optional(Type.Boolean()),
        reason: Type.Optional(Type.String()),
        measureGoals: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        evidence: Type.Optional(Type.String()),
      }),
      measurements: Type.Optional(
        Type.Array(
          Type.Object({
            goalId: Type.String({ minLength: 1 }),
            valid: Type.Boolean(),
            baseline: Type.Optional(Type.Array(Type.Number())),
            candidate: Type.Optional(Type.Array(Type.Number())),
            reason: Type.Optional(Type.String()),
          }),
        ),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!active) {
        return {
          content: [{ type: "text", text: "No active /empirical-research run." }],
          isError: true,
        };
      }

      const run = active;
      const goalById = new Map(run.goalsResult.goals.map((g) => [g.id, g]));
      const measurements = [...(params.measurements ?? [])];
      const measuredIds = new Set(measurements.map((m) => m.goalId));

      let ran = Boolean(params.experiment?.ran) && run.settings.allowExperiments;
      let gatePassed = params.experiment?.gatePassed;
      const targetCwd = run.state.worktree ?? run.cwd;

      if (ran) {
        const toMeasure = (params.experiment?.measureGoals ?? []).filter(
          (id) => !measuredIds.has(id),
        );
        const sampleCount = Math.max(2, run.settings.sampleRuns ?? 3);

        for (const goalId of toMeasure) {
          const goal = goalById.get(goalId);
          if (!goal) {
            measurements.push({
              goalId,
              valid: false,
              baseline: [],
              candidate: [],
              reason: `Unknown goal id "${goalId}"`,
            });
            continue;
          }
          const baseline = [];
          const candidate = [];
          let failureReason = null;

          for (let i = 0; i < sampleCount; i += 1) {
            const bRes = await measureGoalOnce(goal, {
              cwd: run.cwd,
              timeoutMs: run.settings.commandTimeoutMs,
              runCommand,
            });
            if (bRes.status === "cant-tell") {
              failureReason = `baseline sample ${i + 1}: ${bRes.reason}`;
              break;
            }
            baseline.push(bRes.value);

            const cRes = await measureGoalOnce(goal, {
              cwd: targetCwd,
              timeoutMs: run.settings.commandTimeoutMs,
              runCommand,
            });
            if (cRes.status === "cant-tell") {
              failureReason = `candidate sample ${i + 1}: ${cRes.reason}`;
              break;
            }
            candidate.push(cRes.value);
          }

          measurements.push(
            failureReason
              ? { goalId, valid: false, baseline, candidate, reason: failureReason }
              : { goalId, valid: true, baseline, candidate },
          );
        }

        if (gatePassed === undefined) {
          const gateGoals = (params.experiment?.measureGoals ?? [])
            .map((id) => goalById.get(id))
            .filter(Boolean);
          const uniqueGates = [...new Set(gateGoals.map((g) => g.verification))];
          if (uniqueGates.length === 0) {
            gatePassed = false;
          } else {
            gatePassed = true;
            for (const gateCmd of uniqueGates) {
              const gRes = await runCommand(gateCmd, {
                cwd: targetCwd,
                timeoutMs: run.settings.commandTimeoutMs,
              });
              if (gRes.exitCode !== 0) {
                gatePassed = false;
                break;
              }
            }
          }
        }
      } else {
        gatePassed = false;
      }

      if (run.state.phase === "experimenting") {
        const expNext = step(run.state, {
          type: "experiment_finished",
          ran,
          gatePassed: Boolean(gatePassed),
        });
        run.state = expNext.state;
      }

      const computed = computeVerdict({
        trusted: true,
        principlesResult: run.principlesResult,
        goalsResult: run.goalsResult,
        principleChecks: params.principleChecks,
        goalChecks: params.goalChecks,
        experiment: {
          ran,
          gatePassed: Boolean(gatePassed),
          reason: params.experiment?.reason,
          ...(run.jobEvidence ? { jobEvidence: run.jobEvidence } : {}),
        },
        measurements,
      });

      const verdictNext = step(run.state, {
        type: "verdict_computed",
        verdict: computed.verdict,
      });
      run.state = verdictNext.state;
      await applyEffects(verdictNext.effects, run.cwd);

      if (TERMINAL_PHASES.has(run.state.phase)) {
        active = null;
      }

      let trailNote = "";
      if (isTrailLoaded()) {
        const evidence = String(params.experiment?.evidence ?? "").trim() || ".pi/goals.json";
        const check = await checkEvidence(evidence, run.cwd, (gitArgs) =>
          typeof pi.exec === "function"
            ? pi.exec("git", ["-C", run.cwd, ...gitArgs], { timeout: 10_000 })
            : execGit(["-C", run.cwd, ...gitArgs], { cwd: run.cwd, timeoutMs: 10_000 }),
        );
        const file = appendDecision(
          run.cwd,
          {
            phase: "empirical-research",
            decision: `${computed.verdict}: ${run.ask}`,
            why: (computed.reasons ?? []).join("; "),
            evidence,
            result: computed.verdict,
          },
          { started: trailStarted, session: ctx?.sessionManager?.getSessionId?.() },
        );
        trailStarted = true;
        trailNote = `\nTrail: ${describeResult(file, check)}`;
      }

      const notice = `${formatVerdictNotice(run.ask, computed)}${trailNote}`;
      const level = computed.verdict === "proceed" ? "info" : "warning";
      ctx?.ui?.notify?.(notice, level);

      return {
        content: [{ type: "text", text: notice }],
      };
    },
  });

  const handler = async (args, ctx) => {
    const cwd = ctx.cwd ?? process.cwd();
    const ask = String(args ?? "").trim();
    if (!ask) {
      ctx.ui?.notify?.(
        "Usage: /empirical-research <ask> | stop | eval [build|grade <file>]",
        "error",
      );
      return;
    }
    if (ask === "eval" || ask.startsWith("eval ")) {
      handleEvalCommand(ask.slice(4).trim(), cwd, ctx);
      return;
    }
    if (ask === "stop") {
      if (!active) {
        ctx.ui?.notify?.("empirical-research: no active run to stop", "info");
        return;
      }
      await interruptActive("stopped by user", ctx, { notifyCantTell: true });
      return;
    }
    if (active) {
      ctx.ui?.notify?.("empirical-research: a run is already active; stop it first", "error");
      return;
    }
    if (!isProjectTrusted(ctx)) {
      ctx.ui?.notify?.(
        "empirical-research: can't tell — project is not trusted; refusing to read .pi/principles.md or .pi/goals.json.",
        "error",
      );
      return;
    }

    const loadedSettings = loadAgentsSettings(cwd, ctx);
    if (!loadedSettings.ok) {
      ctx.ui?.notify?.(`empirical-research: can't tell — ${loadedSettings.error}`, "error");
      return;
    }
    const settings = loadedSettings.settings;

    const started = step(undefined, {
      type: "start",
      ask,
      allowExperiments: settings.allowExperiments,
    });
    let state = started.state;

    const principlesResult = loadPrinciples(cwd, ctx);
    const goalsResult = loadGoals(cwd, ctx);
    const filesOk = principlesResult.ok && goalsResult.ok;
    const fileReasons = [
      ...(principlesResult.ok ? [] : principlesResult.errors),
      ...(goalsResult.ok ? [] : goalsResult.errors),
    ];

    const loaded = step(state, {
      type: "files_loaded",
      ok: filesOk,
      reason: fileReasons.join("; "),
    });
    state = loaded.state;

    if (!filesOk) {
      ctx.ui?.notify?.(
        `empirical-research: can't tell\n${fileReasons.map((r) => `- ${r}`).join("\n")}`,
        "error",
      );
      return;
    }

    const checked = step(state, { type: "checks_recorded" });
    state = checked.state;

    let worktree = null;
    if (state.phase === "experimenting") {
      try {
        worktree = await createWorktree(cwd);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const failed = step(state, { type: "error", reason: msg });
        state = failed.state;
        ctx.ui?.notify?.(`empirical-research: can't tell — ${msg}`, "error");
        return;
      }
      if (worktree) {
        const wtStep = step(state, { type: "worktree_created", worktree });
        state = wtStep.state;
      }
    }

    active = {
      cwd,
      ask,
      state,
      settings,
      principlesResult,
      goalsResult,
      jobEvidence: null,
    };

    pi.sendUserMessage(
      buildEmpiricalResearchPrompt({
        ask,
        principlesResult,
        goalsResult,
        settings,
        worktree,
      }),
      { deliverAs: "followUp" },
    );
  };

  pi.registerCommand("empirical-research", {
    description:
      "Test an ask against .pi/principles.md and .pi/goals.json, or run eval: /empirical-research <ask> | stop | eval [build|grade <file>]",
    handler,
  });
}
