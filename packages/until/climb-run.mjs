// climb-run.mjs — pi wiring for /climb: the baseline, the per-settle attempt,
// the TSV log and the run plan file. Every transition is decided by the pure
// step() in lifecycle.mjs; this module measures, reads the tree and carries out
// the effects it returns.
//
// The loop reports and the agent reverts: an extension that resets the user's
// tree would be a destructive action. What the loop does enforce is that a
// rejected attempt is undone before the next one counts, by comparing the
// tree's content with the last accepted state.

import { parseCounters } from "../../shared/measure.mjs";
import { appendRunRow, startRunLog } from "../../shared/runs.mjs";
import { CLIMB_TSV_HEADER, formatRange, hypothesisOf, parseClimbArgs, spread } from "./climb.mjs";
import { canResume, step } from "./lifecycle.mjs";
import { latestPlanPath, planPathFor, readPlan, writePlan } from "./run-plan.mjs";
import { workingTreeId } from "./tree.mjs";
import { setClimbAwaitingRevert, setLoopActive } from "../../shared/mode-flags.mjs";
import { messageText } from "../../shared/message-text.mjs";

const COMMAND_TIMEOUT_MS = 10 * 60_000;
const STATUS_ID = "climb";

/** Run the gate, then the metric `runs` times. Returns the observation decideClimb takes. */
async function observe(exec, loop) {
  const gate = await exec("sh", ["-c", loop.gate], { timeout: COMMAND_TIMEOUT_MS });
  if (gate.code !== 0) return { gateCode: gate.code, samples: [], workOk: false };
  const samples = [];
  for (let i = 0; i < loop.runs; i++) {
    const result = await exec("sh", ["-c", loop.metric], { timeout: COMMAND_TIMEOUT_MS });
    if (result.code !== 0)
      return { gateCode: 0, samples, workOk: false, why: `metric exited ${result.code}` };
    try {
      const sample = parseCounters(result.stdout);
      if (!Number.isFinite(sample.value)) throw new Error("metric printed no finite value");
      samples.push(sample.value);
    } catch (error) {
      return { gateCode: 0, samples, workOk: false, why: error.message };
    }
  }
  return { gateCode: 0, samples, workOk: true };
}

/** Register /climb. `isOtherLoopActive` keeps it from running alongside /until. */
export function installClimb(pi, { isOtherLoopActive = () => false, treeId = workingTreeId } = {}) {
  let loop;
  let lastText = "";
  let reminder;
  let planWarned = false;
  // The newest plan whose save failed, per cwd. The disk still holds an older plan, so
  // resume trusts this one: a run that ended (stop, cap) or moved on stays that way. It
  // lives only as long as this process, and a later save that lands in that cwd clears it.
  // Keyed by cwd, so a save in one cwd never forgets another cwd's unsaved plan.
  const unsaved = new Map();
  // Compaction entries already accounted for, by id, so one compaction is
  // reminded about once however many routes report it.
  const seenCompactions = new Set();
  const exec = (cmd, args, opts) => pi.exec(cmd, args, opts);

  /** The plan is a record for resuming, like the log: a failed write warns once and never stops the loop. */
  const savePlan = (plan, ctx) => {
    try {
      writePlan(planPathFor(plan.logPath), plan);
      unsaved.delete(ctx.cwd ?? process.cwd());
    } catch (error) {
      unsaved.set(ctx.cwd ?? process.cwd(), plan);
      if (planWarned) return;
      planWarned = true;
      ctx.ui?.notify?.(
        `climb: cannot update the run plan, resume may be stale: ${String(error)}`,
        "warning",
      );
    }
  };

  /**
   * The plan resume and the idle status trust: the newer one whose save failed in this
   * cwd, if any, else the newest plan file. Like `Known` in the TLA+ model.
   */
  const readKnownPlan = (cwd) => {
    if (unsaved.has(cwd)) return { ok: true, plan: unsaved.get(cwd) };
    const path = latestPlanPath(cwd);
    return path ? readPlan(path) : undefined;
  };

  /** What /climb says when no loop is running: a run that can be resumed, if the last plan is one. */
  const idleStatus = (cwd) => {
    const read = readKnownPlan(cwd);
    if (!read?.ok || !canResume(read.plan.status)) return "climb: no loop running";
    const { status, iteration, args, best } = read.plan;
    return `climb: no loop running; ${status === "running" ? "an interrupted" : `a ${status}`} run is at attempt ${iteration}/${args.max}, best ${formatRange(best)}; /climb resume continues it`;
  };

  // Other extensions read these: done-gate defers its settle nudge while a loop
  // owns agent_before_settle, and diagnosis-nudge lets a rejected attempt be reverted.
  const syncFlags = () => {
    setLoopActive("climb", Boolean(loop));
    setClimbAwaitingRevert(Boolean(loop?.awaitingRevert));
  };

  /** The ids of the compaction entries on the session's active branch; none when it cannot be read. */
  const branchCompactions = (ctx) => {
    try {
      const branch = ctx?.sessionManager?.getBranch?.() ?? [];
      return branch.filter((entry) => entry?.type === "compaction").map((entry) => entry.id);
    } catch {
      return [];
    }
  };

  /** Count the compactions not seen before, and remember them. `reported` is an id an event named. */
  const takeNewCompactions = (ctx, reported) => {
    let fresh = 0;
    for (const id of [...branchCompactions(ctx), ...(reported === undefined ? [] : [reported])]) {
      if (seenCompactions.has(id)) continue;
      seenCompactions.add(id);
      fresh += 1;
    }
    return fresh;
  };

  /** Carry out a transition's effects. Returns the message to send, if it has one. */
  const apply = ({ state, effects }, ctx) => {
    loop = state?.phase === "running" ? state : undefined;
    const out = {};
    for (const effect of effects) {
      if (effect.type === "log") appendRunRow(state.logPath, effect.cells);
      else if (effect.type === "plan") savePlan(effect.plan, ctx);
      else if (effect.type === "status") ctx.ui?.setStatus?.(STATUS_ID, effect.text);
      else if (effect.type === "notify") ctx.ui?.notify?.(effect.title, effect.level);
      else if (effect.type === "remind") reminder = effect.content;
      else if (effect.type === "continue") out.continue = effect.content;
      else if (effect.type === "kickoff") out.kickoff = effect.content;
    }
    if (!loop) reminder = undefined;
    syncFlags();
    return out;
  };
  const resume = (event, content) => {
    const note = reminder ? `${reminder}\n\n` : "";
    reminder = undefined;
    return {
      entries: [
        ...(event?.entries ?? []),
        { type: "custom_message", customType: "climb", content: note + content, display: true },
      ],
      continue: true,
    };
  };

  // A session that starts while a loop is in memory (a reload, /new, a resume)
  // would otherwise drop it unrecorded. It is parked as paused instead; only an
  // explicit /climb resume ever continues it.
  pi.on("session_start", (_event, ctx) => {
    apply(step(loop, { type: "session_reset" }), ctx);
    loop = undefined;
    seenCompactions.clear();
    syncFlags();
    ctx.ui?.setStatus?.(STATUS_ID, undefined);
  });

  // Compaction can fold the kickoff away. The run's plan file is named again in
  // the next message the loop sends the agent. Two routes report a compaction:
  // pi's session_compact event (a manual or native one, which names its entry),
  // and the entry itself on the session branch, found before each attempt.
  // pi-safe-compact's turn-boundary route appends the entry and emits no event,
  // so the branch is the only place it shows. An entry is reminded about once.
  pi.on("session_compact", (event, ctx) => {
    const id = event?.compactionEntry?.id;
    if (id !== undefined && seenCompactions.has(id)) return;
    takeNewCompactions(ctx, id);
    apply(step(loop, { type: "compacted" }), ctx);
  });

  pi.on("message_end", (event) => {
    if (event?.message?.role !== "assistant") return;
    const text = messageText(event.message.content).trim();
    if (text) lastText = text;
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!loop) return;
    if (takeNewCompactions(ctx) > 0) apply(step(loop, { type: "compacted" }), ctx);
    const current = loop;
    const cwd = ctx.cwd ?? process.cwd();
    const tree = event?.outcome === "completed" ? await treeId(cwd) : undefined;
    if (loop !== current) return;
    let result = step(loop, { type: "settled", outcome: event?.outcome, tree });
    if (result.effects.some((effect) => effect.type === "measure")) {
      loop = result.state;
      const hypothesis = hypothesisOf(lastText);
      lastText = "";
      const obs = await observe(exec, result.state);
      // /climb pause or stop (or a new session) ended this loop while it measured.
      if (loop !== result.state) return;
      result = step(result.state, { type: "measured", obs, hypothesis, tree });
    }
    const out = apply(result, ctx);
    return out.continue === undefined ? undefined : resume(event, out.continue);
  });

  pi.registerCommand("climb", {
    description:
      'Metric loop, one change per measurement: /climb [--max N] [--min N] [--runs N] [--higher|--lower] --target <n> --gate "<cmd>" <metric-cmd> [-- task] | pause | resume | stop',
    handler: async (args, ctx) => {
      const parsed = parseClimbArgs(args);
      const cwd = ctx.cwd ?? process.cwd();
      if (parsed.kind === "error") {
        ctx.ui?.notify?.(`climb: ${parsed.message}`, "error");
        return;
      }
      if (parsed.kind === "status") {
        ctx.ui?.notify?.(
          loop
            ? `climb: attempt ${loop.iteration}/${loop.max}, best ${formatRange(loop.best)}, target ${loop.target}, log ${loop.logPath}`
            : idleStatus(cwd),
          "info",
        );
        return;
      }
      if (parsed.kind === "stop") {
        apply(step(loop, { type: "stop" }), ctx);
        return;
      }
      if (parsed.kind === "pause") {
        const tree = loop ? await treeId(cwd) : undefined;
        apply(step(loop, { type: "pause", tree }), ctx);
        return;
      }
      if (parsed.kind === "resume") {
        const read = readKnownPlan(cwd);
        if (!read) {
          ctx.ui?.notify?.("climb: no run plan in .pi/runs to resume", "error");
          return;
        }
        if (!read.ok) {
          ctx.ui?.notify?.(`climb: ${read.why}`, "error");
          return;
        }
        const tree = await treeId(cwd);
        takeNewCompactions(ctx); // earlier compactions are not this run's to be reminded about
        const out = apply(
          step(loop, {
            type: "resume",
            plan: read.plan,
            tree,
            otherActive: isOtherLoopActive(),
          }),
          ctx,
        );
        if (out.kickoff) await pi.sendUserMessage(out.kickoff, { deliverAs: "followUp" });
        return;
      }
      if (loop || isOtherLoopActive()) {
        ctx.ui?.notify?.("climb: a loop is already running; stop it first", "error");
        return;
      }

      const acceptedTree = await treeId(cwd);
      if (!acceptedTree) {
        ctx.ui?.notify?.("climb: needs a git work tree to check reverts", "error");
        return;
      }
      ctx.ui?.notify?.("climb: measuring the baseline on the untouched tree", "info");
      const baseline = await observe(exec, parsed);
      if (baseline.gateCode !== 0) {
        ctx.ui?.notify?.(
          `climb: the gate exits ${baseline.gateCode} on the untouched tree; make it pass first`,
          "error",
        );
        return;
      }
      if (!baseline.workOk) {
        ctx.ui?.notify?.(`climb: baseline measurement failed: ${baseline.why}`, "error");
        return;
      }
      let logPath;
      try {
        logPath = startRunLog(cwd, "climb", CLIMB_TSV_HEADER);
      } catch (error) {
        ctx.ui?.notify?.(`climb: cannot write the log: ${String(error)}`, "error");
        return;
      }
      takeNewCompactions(ctx);
      const out = apply(
        step(undefined, {
          type: "start",
          args: parsed,
          best: spread(baseline.samples),
          tree: acceptedTree,
          logPath,
          at: new Date().toISOString(),
        }),
        ctx,
      );
      if (out.kickoff) await pi.sendUserMessage(out.kickoff, { deliverAs: "followUp" });
    },
  });

  return { active: () => loop !== undefined };
}
