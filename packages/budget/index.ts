// index.ts — pi extension: proactive opt-in turn, token, and cost guardrails.
//
// Off by default. When caps are set via PI_BUDGET_MAX_* or /budget, tracks
// usage per user input run and pauses before the next tool_call with a
// serialized confirmation dialog (or blocks cleanly in non-UI mode).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { enqueueDialog } from "../../shared/dialog-queue.mjs";
import {
  BUDGET_CHOICES,
  BUDGET_USAGE,
  CHOICE_BUMP,
  CHOICE_BYPASS,
  applyBudgetCaps,
  bumpBudget,
  bypassBudgetForRun,
  checkBudget,
  createBudgetState,
  disableBudget,
  formatBudgetReport,
  formatBudgetStatus,
  parseBudgetArgs,
  recordMessageEnd,
  recordTurnEnd,
  resetRun,
  resetSession,
} from "./budget.mjs";

const COMMAND = "budget";
const STATUS_ID = "budget";

export default function piBudgetExtension(pi: ExtensionAPI) {
  const state = createBudgetState(process.env);
  let generation = 0;

  const notify = (ctx: ExtensionContext, text: string, level = "info") => {
    try {
      ctx?.ui?.notify?.(text, level);
    } catch {
      // A missing or unhappy UI must never turn into a failed hook.
    }
  };

  const updateStatus = (ctx: ExtensionContext) => {
    try {
      ctx?.ui?.setStatus?.(STATUS_ID, formatBudgetStatus(state));
    } catch {
      // Ignore UI status errors so hooks remain non-fatal.
    }
  };

  const readBranch = (ctx: ExtensionContext) => {
    try {
      return ctx?.sessionManager?.getBranch?.() ?? null;
    } catch {
      return null;
    }
  };

  pi.on("session_start", (_event, ctx) => {
    generation += 1;
    const loaded = createBudgetState(process.env, { ctx }).caps;
    state.caps = { ...loaded };
    state.runCaps = { ...loaded };
    resetSession(state, readBranch(ctx));
    updateStatus(ctx);
  });

  pi.on("input", (_event, ctx) => {
    generation += 1;
    resetRun(state);
    updateStatus(ctx);
  });

  pi.on("message_end", (event, ctx) => {
    if (recordMessageEnd(state, event)) {
      updateStatus(ctx);
    }
  });

  pi.on("turn_end", (event, ctx) => {
    recordTurnEnd(state, event, readBranch(ctx));
    updateStatus(ctx);
  });

  pi.on("tool_call", async (event, ctx) => {
    const initial = checkBudget(state);
    if (!initial.exceeded) return undefined;

    const hasUI = ctx?.hasUI === true;
    const select = hasUI && typeof ctx?.ui?.select === "function" ? ctx.ui.select : null;
    if (!select) {
      notify(ctx, `Budget exceeded (no UI) — ${initial.summary}`, "warning");
      return {
        block: true,
        reason: `Budget limit exceeded (${initial.summary}) and no interactive UI is available. Stop making tool calls and report your progress to the user, or ask them to adjust the limit with /budget.`,
      };
    }

    const epoch = generation;
    let outcome: { action: string; check: { summary: string } };
    try {
      outcome = await enqueueDialog(async () => {
        if (epoch !== generation) {
          return { action: "stop", check: initial };
        }
        // Re-check inside the queue: an earlier sibling tool call in the same
        // batch may have already bumped or disabled the cap for this run.
        const current = checkBudget(state);
        if (!current.exceeded) {
          return { action: "allow", check: current };
        }

        const toolName = String(event?.toolName ?? "tool");
        const title = [
          `Budget reached: ${current.summary}`,
          `Next tool call: ${toolName}`,
          "Choose how to proceed:",
        ].join("\n");
        const selected = await select(title, BUDGET_CHOICES);
        if (epoch !== generation) {
          return { action: "stop", check: current };
        }
        if (selected === CHOICE_BUMP) {
          bumpBudget(state, current.kind);
          updateStatus(ctx);
          return { action: "bump", check: current };
        }
        if (selected === CHOICE_BYPASS) {
          bypassBudgetForRun(state);
          updateStatus(ctx);
          return { action: "bypass", check: current };
        }
        return { action: "stop", check: current };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `Budget dialog failed — ${message}`, "error");
      return {
        block: true,
        reason: `Budget limit exceeded (${initial.summary}) and the confirmation dialog failed (${message}). Stop and report your progress to the user.`,
      };
    }

    if (outcome.action === "allow") return undefined;
    if (outcome.action === "bump") {
      notify(ctx, `Budget cap raised (+50%) for this run.`, "info");
      return undefined;
    }
    if (outcome.action === "bypass") {
      notify(ctx, "Budget cap disabled for this run.", "warning");
      return undefined;
    }

    notify(ctx, `Budget stopped — ${outcome.check.summary}`, "warning");
    return {
      block: true,
      reason: `Budget limit reached (${outcome.check.summary}) and the user chose to stop here. Stop making tool calls and summarize your progress so far.`,
    };
  });

  pi.registerCommand(COMMAND, {
    description: "Configure or inspect per-run turn, token, and cost budget caps",
    handler: async (args, ctx) => {
      const parsed = parseBudgetArgs(args);
      if (parsed.kind === "status") {
        notify(ctx, formatBudgetReport(state), "info");
        return;
      }
      if (parsed.kind === "help") {
        notify(ctx, BUDGET_USAGE, "info");
        return;
      }
      if (parsed.kind === "off") {
        disableBudget(state);
        updateStatus(ctx);
        notify(ctx, "Budget caps disabled for this session.", "info");
        return;
      }
      if (parsed.kind === "reset") {
        resetRun(state);
        updateStatus(ctx);
        notify(ctx, "Budget run counters reset.", "info");
        return;
      }
      if (parsed.kind === "set") {
        applyBudgetCaps(state, parsed.caps);
        updateStatus(ctx);
        notify(ctx, formatBudgetReport(state), "info");
        return;
      }
      notify(ctx, `${parsed.message}\n${BUDGET_USAGE}`, "warning");
    },
  });
}
