import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { revisionSnapshot } from "../../shared/revision.mjs";
import { bindSystemOne } from "../../shared/systemone-session.mjs";
import { LOCAL_READ } from "../../shared/tool-annotations.mjs";
import {
  breakpointEnabled,
  createBreakpointState,
  evaluateBreakpoint,
  noteToolResult,
  startUserTurn,
  SUGGESTION_TEXT,
} from "./breakpoint.mjs";
import { recordFeedback } from "./feedback.mjs";
import { formatQuality, runQuality } from "./quality.mjs";
import { qualityPrompt } from "./workflow.mjs";

/** Jev's breakpoint question gets a short deadline; a slow answer is no suggestion. */
const BREAKPOINT_TIMEOUT_MS = 8000;

function installBreakpointSuggestion(pi: ExtensionAPI) {
  // Before any `on`: the Jev call's ledger entry is appended through the bound pi.
  bindSystemOne(pi, "quality-breakpoint");
  let breakpoint = createBreakpointState();

  // A new or switched session starts with no baseline, turn count or cooldown.
  for (const name of ["session_start", "session_tree"]) {
    pi.on(name, () => {
      breakpoint = createBreakpointState();
    });
  }

  // A new user input is a new user turn; the tree as it stands is the baseline.
  pi.on("input", async (_event, ctx) => {
    if (!breakpointEnabled(process.env, ctx)) return;
    await startUserTurn(breakpoint, () => revisionSnapshot(ctx?.cwd ?? process.cwd()));
  });

  pi.on("tool_result", (event, ctx) => {
    if (!breakpointEnabled(process.env, ctx)) return;
    noteToolResult(breakpoint, { toolName: event?.toolName, isError: event?.isError });
  });

  pi.on("agent_end", async (event, ctx) => {
    if (!breakpointEnabled(process.env, ctx)) return;
    const cwd = ctx?.cwd ?? process.cwd();
    const result = await evaluateBreakpoint(breakpoint, {
      messages: event?.messages,
      snapshot: () => revisionSnapshot(cwd),
      signal: AbortSignal.timeout(BREAKPOINT_TIMEOUT_MS),
      ctx,
    });
    if (!result.suggest) return;
    // A suggestion for the next user prompt: nextTurn never starts a turn.
    // Delivery problems are not worth disturbing the session over.
    try {
      pi.sendMessage(
        { customType: "quality-breakpoint", content: SUGGESTION_TEXT, display: true },
        { deliverAs: "nextTurn" },
      );
      ctx?.ui?.notify?.(SUGGESTION_TEXT, "info");
    } catch {
      // Ignored: the suggestion is optional.
    }
  });
}

export default function piQualityExtension(pi: ExtensionAPI) {
  if (typeof pi.on === "function") {
    installBreakpointSuggestion(pi);
    pi.on("agent_settled", (event, ctx) => recordFeedback(pi, event, ctx));
  }
  pi.registerCommand("quality", {
    description:
      "Clean up repository-wide code smells and add native lint prevention; /quality --scan reports without queuing edits",
    handler: async (args, ctx) => {
      const mode = args.trim();
      if (mode && mode !== "--scan") {
        ctx.ui?.notify?.("Usage: /quality [--scan]", "info");
        return;
      }
      const report = await runQuality({
        cwd: ctx.cwd ?? process.cwd(),
        exec: (cmd, argv, opts) => pi.exec(cmd, argv, opts),
        signal: ctx.signal,
      });
      ctx.ui?.notify?.(formatQuality(report), report.ok ? "info" : "warning");
      if (!mode && report.root && !ctx.signal?.aborted) {
        pi.sendUserMessage(qualityPrompt(report), { deliverAs: "followUp" });
      }
    },
  });

  pi.registerTool({
    name: "quality_scan",
    label: "quality_scan",
    exposure: "deferred",
    annotations: LOCAL_READ,
    description:
      "Read-only repository quality scan (the same scanners as /quality --scan: crap and deadwood). " +
      "Returns structured findings, scanner errors, or unsupported-language gaps plus summary text " +
      "without editing files or queuing a cleanup prompt.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      const report = await runQuality({
        cwd: ctx.cwd ?? process.cwd(),
        exec: (cmd, argv, opts) => pi.exec(cmd, argv, opts),
        signal: signal ?? ctx.signal,
      });
      return {
        content: [{ type: "text", text: formatQuality(report) }],
        details: report,
        structuredContent: report,
      };
    },
  });
}
