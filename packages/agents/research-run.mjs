// research-run.mjs — extension-owned lifecycle driver for /empirical-research.
//
// Drives research-lifecycle.mjs step(state, event), activates/restores the
// deferred empirical_research_record tool, creates and removes throwaway git
// worktrees in code (with dirty state copied and subdirectory cwd mapped),
// runs optional worktreeSetup, measures relevant goals and runs verification
// gates itself, tracks untouched background-job evidence in the worktree, and
// computes the final verdict via computeVerdict().

import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";

import { Type } from "typebox";

import { isProjectTrusted, loadPackageSettings } from "../../shared/package-settings.mjs";
import { revisionSnapshot } from "../../shared/revision.mjs";
import {
  clearActiveResearchContext,
  setActiveResearchContext,
} from "../../shared/research-context.mjs";
import { LOCAL_DESTRUCTIVE } from "../../shared/tool-annotations.mjs";
import { appendDecision, checkEvidence, describeResult } from "../../shared/trail.mjs";
import { createWorktrees, runGit } from "../../shared/worktree.mjs";
import { handleEvalCommand } from "./research-eval.mjs";

import { loadGoals, loadPrinciples } from "./core-files.mjs";
import { evaluateJobEvidence, measureGoalOnce } from "./measure-goals.mjs";
import { agentDirFor } from "./prose-audit.mjs";
import { TERMINAL_PHASES, step } from "./research-lifecycle.mjs";
import { buildEmpiricalResearchPrompt } from "./research-prompt.mjs";
import { computeVerdict } from "./verdict.mjs";

const RECORD_TOOL = "empirical_research_record";

function sameRevision(a, b) {
  return Boolean(a?.fingerprint && a.head === b?.head && a.fingerprint === b.fingerprint);
}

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

function normalizeWorktree(raw, fallbackRoot) {
  if (!raw) return null;
  if (typeof raw === "string") {
    return { root: fallbackRoot, path: raw, branch: null, base: null, cwd: raw, baseline: null };
  }
  return raw;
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
 * Install /empirical-research, empirical_research_record tool, and lifecycle hooks.
 * Optional overrides in `deps` allow deterministic unit and e2e testing.
 */
export function installEmpiricalResearch(pi, deps = {}) {
  const worktrees =
    deps.worktrees ??
    createWorktrees({
      agentDir: deps.agentDir ?? agentDirFor(),
      worktreeDir: "empirical-research-worktrees",
      branchPrefix: "pi-empirical-research/",
    });

  const createWorktree =
    deps.createWorktree ??
    (async (cwd) => {
      const inside = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd });
      if (inside.code !== 0 || inside.stdout.trim() !== "true") {
        return null;
      }
      return worktrees.create(cwd, "research");
    });

  const removeWorktree =
    deps.removeWorktree ??
    (async (cwd, wt) => {
      if (!wt) return;
      if (typeof wt === "object" && wt.root) {
        await worktrees.remove(wt);
        return;
      }
      const wtPath = typeof wt === "string" ? wt : wt.path;
      if (!wtPath) return;
      await runGit(["worktree", "remove", "--force", wtPath], { cwd });
      await rm(wtPath, { recursive: true, force: true }).catch(() => {});
    });

  const isWorktreeChanged =
    deps.isWorktreeChanged ??
    (async (wt) => {
      if (!wt || !wt.baseline) return true;
      const left = await worktrees.describe(wt);
      return left.known ? left.changed : true;
    });

  const runCommand = deps.runCommand ?? execShell;
  const snapshot = deps.snapshot ?? revisionSnapshot;

  let nextRunId = 1;
  let active = null;
  let trailStarted = false;

  function isTrailLoaded() {
    if (typeof deps.isTrailLoaded === "function") return Boolean(deps.isTrailLoaded());
    let list = [];
    if (typeof pi.getAllTools === "function") list = pi.getAllTools();
    else if (typeof pi.getActiveTools === "function") list = pi.getActiveTools();
    return Array.isArray(list)
      ? list.some((t) => (typeof t === "string" ? t : t?.name) === "decision_log")
      : false;
  }

  function activateRecordTool(run) {
    if (typeof pi.setActiveTools !== "function") return;
    let current = [];
    if (typeof pi.getActiveTools === "function") {
      try {
        current = pi.getActiveTools() ?? [];
      } catch {
        current = [];
      }
    }
    if (run.previousTools === null) {
      run.previousTools = [...current];
    }
    if (!current.includes(RECORD_TOOL)) {
      pi.setActiveTools([...current, RECORD_TOOL]);
    }
  }

  function restoreTools(run) {
    if (!run || run.previousTools === null) return;
    if (typeof pi.setActiveTools === "function") {
      try {
        pi.setActiveTools(run.previousTools);
      } catch {
        // Ignore host tool-list errors on teardown.
      }
    }
    run.previousTools = null;
  }

  async function applyEffects(run, effects) {
    for (const eff of effects) {
      if (eff.type === "cleanup_worktree" && eff.worktree) {
        try {
          await removeWorktree(run.cwd, run.worktreeInfo ?? eff.worktree);
        } catch {
          // Best-effort cleanup; state still moves to cleaned so no loop stalls.
        }
        run.worktreeInfo = null;
        if (run.state?.phase === "cleaning") {
          const cleaned = step(run.state, { type: "worktree_cleaned" });
          run.state = cleaned.state;
        }
      }
    }
  }

  async function finishRun(run, eventType, reason, ctx, { notifyCantTell = false } = {}) {
    if (!run || active !== run) return;
    // Clear active before async cleanup so a concurrent or newer run is never clobbered.
    active = null;
    clearActiveResearchContext();
    restoreTools(run);
    const next = step(run.state, { type: eventType, reason });
    run.state = next.state;
    await applyEffects(run, next.effects);
    if (notifyCantTell) {
      ctx?.ui?.notify?.(`empirical-research: can't tell — ${reason}`, "warning");
    }
  }

  pi.on("before_agent_start", () => {
    if (!active) return;
    active.taskStarted = true;
    activateRecordTool(active);
  });

  pi.on("tool_result", async (event) => {
    const run = active;
    if (!run) return;
    if (event?.toolName === "terminal_start") {
      const job = event.details?.job;
      if (job?.version === 1 && typeof job.id === "string") {
        run.launchedJobs.add(job.id);
      }
      return;
    }
    if (event?.toolName !== "terminal_read") return;
    const jobId = event.input?.id;
    if (!jobId || !run.launchedJobs.has(jobId)) return;
    const job = event.details?.job;
    // Reading an unfinished job must not poison the run.
    if (job?.status !== "exited") return;
    run.launchedJobs.delete(jobId);
    // Only accept jobs that ran inside the throwaway worktree at its current revision.
    const wtCwd = run.worktreeInfo?.cwd;
    if (!wtCwd) return;
    const currentRevision = await snapshot(wtCwd);
    if (active !== run) return;
    const ev = evaluateJobEvidence(event, wtCwd, currentRevision);
    if (ev.accepted && ev.job?.input?.command) {
      run.acceptedJobs.set(ev.job.input.command, ev.job);
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const run = active;
    if (!run || !run.taskStarted) return;
    // Only handle interruptions here; completed turns may be continued by other
    // extensions in agent_before_settle and settle cleanly in agent_settled.
    if (event?.outcome && event.outcome !== "completed") {
      await finishRun(run, "interrupt", `run interrupted (${event.outcome})`, ctx, {
        notifyCantTell: true,
      });
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const run = active;
    if (!run || !run.taskStarted) return;
    await finishRun(run, "interrupt", "turn settled without recorded results", ctx, {
      notifyCantTell: true,
    });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (active) await finishRun(active, "interrupt", "session shutdown", ctx);
  });

  pi.on("session_start", async (_event, ctx) => {
    trailStarted = false;
    if (active) await finishRun(active, "interrupt", "new session started", ctx);
  });

  pi.registerTool({
    name: RECORD_TOOL,
    label: "Empirical research record",
    exposure: "deferred",
    annotations: LOCAL_DESTRUCTIVE,
    description:
      "Record per-id principle/goal checks and whether the falsifying experiment ran for the active " +
      "/empirical-research run. The extension itself runs goal measurements and verification gates, " +
      "computes the fail-closed verdict in code, and cleans up the throwaway worktree.",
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
        reason: Type.Optional(Type.String()),
        evidence: Type.Optional(Type.String()),
      }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const run = active;
      if (!run) {
        return {
          content: [{ type: "text", text: "No active /empirical-research run." }],
          isError: true,
        };
      }
      const runId = run.id;

      // Record checks into the lifecycle only now that actual checks exist.
      const afterChecks = step(run.state, { type: "checks_recorded" });
      run.state = afterChecks.state;

      const goalById = new Map(run.goalsResult.goals.map((g) => [g.id, g]));
      const relevantGoals = (params.goalChecks ?? [])
        .filter((c) => c?.status === "supports" || c?.status === "conflicts")
        .map((c) => goalById.get(c.id))
        .filter(Boolean);

      let ran = Boolean(params.experiment?.ran) && run.settings.allowExperiments;
      let experimentReason = params.experiment?.reason;
      const measurements = [];
      let gatePassed = false;
      const wtCwd = run.worktreeInfo?.cwd ?? run.state.worktree;

      if (ran) {
        if (!wtCwd) {
          for (const goal of relevantGoals) {
            measurements.push({
              goalId: goal.id,
              valid: false,
              baseline: [],
              candidate: [],
              reason: "No throwaway worktree available to compare candidate against baseline.",
            });
          }
          gatePassed = false;
        } else {
          const changed = await isWorktreeChanged(run.worktreeInfo);
          if (active !== run || active.id !== runId) {
            return {
              content: [{ type: "text", text: "empirical-research run was interrupted." }],
              isError: true,
            };
          }
          if (!changed) {
            ran = false;
            experimentReason =
              "Throwaway worktree is unchanged from its starting tree; experiment did not run.";
          }
        }
      }

      if (ran && wtCwd) {
        const sampleCount = Math.max(2, run.settings.sampleRuns ?? 3);
        for (const goal of relevantGoals) {
          const baseline = [];
          const candidate = [];
          let failureReason = null;

          for (let i = 0; i < sampleCount; i += 1) {
            const bRes = await measureGoalOnce(goal, {
              cwd: run.cwd,
              timeoutMs: run.settings.commandTimeoutMs,
              runCommand,
            });
            if (active !== run || active.id !== runId) {
              return {
                content: [
                  {
                    type: "text",
                    text: "empirical-research run was interrupted during measurement.",
                  },
                ],
                isError: true,
              };
            }
            if (bRes.status === "cant-tell") {
              failureReason = `baseline sample ${i + 1}: ${bRes.reason}`;
              break;
            }
            baseline.push(bRes.value);

            const cRes = await measureGoalOnce(goal, {
              cwd: wtCwd,
              timeoutMs: run.settings.commandTimeoutMs,
              runCommand,
            });
            if (active !== run || active.id !== runId) {
              return {
                content: [
                  {
                    type: "text",
                    text: "empirical-research run was interrupted during measurement.",
                  },
                ],
                isError: true,
              };
            }
            if (cRes.status === "cant-tell") {
              failureReason = `candidate sample ${i + 1}: ${cRes.reason}`;
              break;
            }
            candidate.push(cRes.value);
          }

          measurements.push(
            failureReason
              ? { goalId: goal.id, valid: false, baseline, candidate, reason: failureReason }
              : { goalId: goal.id, valid: true, baseline, candidate },
          );
        }

        const gateGoals =
          relevantGoals.length > 0 ? relevantGoals : run.goalsResult.goals.slice(0, 1);
        const uniqueGates = [...new Set(gateGoals.map((g) => g.verification))];
        gatePassed = uniqueGates.length > 0;
        const currentWtRevision = run.acceptedJobs.size > 0 ? await snapshot(wtCwd) : null;
        if (active !== run || active.id !== runId) {
          return {
            content: [
              {
                type: "text",
                text: "empirical-research run was interrupted during verification.",
              },
            ],
            isError: true,
          };
        }
        for (const gateCmd of uniqueGates) {
          const accepted = run.acceptedJobs.get(gateCmd);
          if (accepted && sameRevision(accepted.after, currentWtRevision)) continue;
          const gRes = await runCommand(gateCmd, {
            cwd: wtCwd,
            timeoutMs: run.settings.commandTimeoutMs,
          });
          if (active !== run || active.id !== runId) {
            return {
              content: [
                {
                  type: "text",
                  text: "empirical-research run was interrupted during verification.",
                },
              ],
              isError: true,
            };
          }
          if (gRes.exitCode !== 0) {
            gatePassed = false;
            break;
          }
        }
      }

      if (active !== run || active.id !== runId) {
        return {
          content: [{ type: "text", text: "empirical-research run was interrupted." }],
          isError: true,
        };
      }

      if (run.state.phase === "checking") {
        const expNext = step(run.state, {
          type: "experiment_finished",
          ran,
          gatePassed,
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
          gatePassed,
          reason: experimentReason,
        },
        measurements,
      });

      const verdictNext = step(run.state, {
        type: "verdict_computed",
        verdict: computed.verdict,
      });
      run.state = verdictNext.state;

      active = null;
      clearActiveResearchContext();
      restoreTools(run);
      await applyEffects(run, verdictNext.effects);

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
        details: { verdict: computed.verdict, reasons: computed.reasons, measurements, gatePassed },
      };
    },
  });

  const handler = async (args, ctx) => {
    const cwd = ctx.cwd ?? process.cwd();
    const ask = String(args ?? "").trim();
    if (!ask) {
      ctx.ui?.notify?.(
        "Usage: /empirical-research <ask> | stop | --eval [build|grade <file>|--live --confirm]",
        "error",
      );
      return;
    }
    if (ask === "--eval" || ask.startsWith("--eval ")) {
      await handleEvalCommand(ask.slice(6).trim(), cwd, ctx, {
        runIsolatedSession: deps.runIsolatedSession,
      });
      return;
    }

    if (ask === "stop") {
      if (!active) {
        ctx.ui?.notify?.("empirical-research: no active run to stop.", "info");
        return;
      }
      await finishRun(active, "interrupt", "stopped by user", ctx, { notifyCantTell: true });
      return;
    }

    if (!ask) {
      ctx.ui?.notify?.("Usage: /empirical-research <ask> | stop", "error");
      return;
    }

    if (active) {
      ctx.ui?.notify?.(
        `empirical-research: a run is already active (${active.ask}). Use /empirical-research stop to cancel it.`,
        "error",
      );
      return;
    }

    if (!isProjectTrusted(ctx)) {
      ctx.ui?.notify?.(
        "empirical-research: can't tell — project is not trusted. Trust the project before loading .pi/principles.md and .pi/goals.json.",
        "error",
      );
      return;
    }

    const loadedSettings = loadAgentsSettings(cwd, ctx);
    if (!loadedSettings.ok) {
      ctx.ui?.notify?.(`empirical-research: ${loadedSettings.error}`, "error");
      return;
    }
    const { settings } = loadedSettings;

    let state = step(null, {
      type: "start",
      ask,
      allowExperiments: settings.allowExperiments,
    }).state;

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

    if (!filesOk || TERMINAL_PHASES.has(state.phase)) {
      ctx.ui?.notify?.(
        `empirical-research: can't tell\n${fileReasons.map((r) => `- ${r}`).join("\n")}`,
        "error",
      );
      return;
    }

    let worktreeInfo = null;
    if (state.phase === "experimenting") {
      try {
        worktreeInfo = normalizeWorktree(await createWorktree(cwd), cwd);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const failed = step(state, { type: "error", reason: msg });
        state = failed.state;
        ctx.ui?.notify?.(`empirical-research: can't tell — ${msg}`, "error");
        return;
      }
      if (worktreeInfo) {
        const wtStep = step(state, { type: "worktree_created", worktree: worktreeInfo.cwd });
        state = wtStep.state;

        const setupCmd =
          typeof settings.worktreeSetup === "string" ? settings.worktreeSetup.trim() : "";
        if (setupCmd) {
          const setupRes = await runCommand(setupCmd, {
            cwd: worktreeInfo.cwd,
            timeoutMs: settings.commandTimeoutMs,
          });
          if (setupRes.exitCode !== 0) {
            const detail = (
              setupRes.stderr ||
              setupRes.stdout ||
              `exit ${setupRes.exitCode}`
            ).trim();
            const reason = `worktreeSetup failed: ${detail}`;
            const failed = step(state, { type: "error", reason });
            state = failed.state;
            try {
              await removeWorktree(cwd, worktreeInfo);
            } catch {
              // Best-effort cleanup.
            }
            ctx.ui?.notify?.(`empirical-research: can't tell — ${reason}`, "error");
            return;
          }
          if (worktreeInfo.baseline) {
            try {
              await worktrees.refreshBaseline(worktreeInfo);
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              try {
                await removeWorktree(cwd, worktreeInfo);
              } catch {
                // Best-effort cleanup.
              }
              ctx.ui?.notify?.(`empirical-research: can't tell — ${msg}`, "error");
              return;
            }
          }
        }
      }
    }

    const run = {
      id: nextRunId++,
      cwd,
      ask,
      state,
      settings,
      principlesResult,
      goalsResult,
      worktreeInfo,
      taskStarted: false,
      previousTools: null,
      launchedJobs: new Set(),
      acceptedJobs: new Map(),
    };
    active = run;
    setActiveResearchContext({
      ask,
      principles: principlesResult.principles,
      goals: goalsResult.goals,
    });
    activateRecordTool(run);

    try {
      await pi.sendUserMessage(
        buildEmpiricalResearchPrompt({
          ask,
          principlesResult,
          goalsResult,
          settings,
          worktree: worktreeInfo?.cwd ?? null,
        }),
        { deliverAs: "followUp" },
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await finishRun(run, "error", `failed to dispatch task: ${msg}`, ctx, {
        notifyCantTell: true,
      });
    }
  };

  pi.registerCommand("empirical-research", {
    description:
      "Test an ask against .pi/principles.md and .pi/goals.json, or run eval: /empirical-research <ask> | stop | --eval [build|grade <file>|--live --confirm]",
    handler,
  });
}
