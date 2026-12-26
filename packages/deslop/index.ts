// index.ts — pi extension: deslop.
//
// An agent that edits a README writes the way models write: "it's worth
// noting", "powerful yet simple", a negation set up to be knocked down. This
// reads the prose an `edit` or `write` just added and, when it carries those
// patterns, appends one note to that tool's result so the agent rewrites the
// sentences while the file is still in front of it.
//
// `tool_result` is the post-edit hook pi provides: a handler there cannot inject
// a message, but it can patch the result the model is about to read.
//
// The pattern check is deterministic (patterns.mjs). TypeSafe verifies it twice
// (verify.mjs): that the flagged patterns do make the text worse before the
// agent is asked to rewrite anything, and that the rewrite still says what the
// flagged text said. Prose files inside the session cwd only. It never blocks
// a tool call and never edits a file itself.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { loadPackageSettings } from "../../shared/package-settings.mjs";
import { bindSystemOne } from "../../shared/systemone-session.mjs";
import { reviewBranch } from "./codeslop.mjs";
import { createDeslopState, observeEdit, resetDeslopState } from "./deslop.mjs";
import { COMMENTS_FLAG, rewriteTask } from "./task.mjs";

function deslopSettings(ctx?: ExtensionContext) {
  return loadPackageSettings("deslop", { env: process.env, ctx });
}

export default function piDeslopExtension(pi: ExtensionAPI) {
  // Before any `on`: Jev's token usage has to land on the tool result it rode on.
  bindSystemOne(pi, "deslop");
  const state = createDeslopState();

  pi.registerCommand("deslop", {
    description:
      "Rewrite existing prose plainly: /deslop <file, directory or pattern>, with --comments for code comments too. Review a branch's code and any lowered bar: /deslop code [base]",
    handler: async (args, ctx) => {
      if (!deslopSettings(ctx).enabled) {
        ctx.ui?.notify?.("deslop is disabled (PI_DESLOP).", "info");
        return;
      }
      const path = args.trim();
      if (!path || path === COMMENTS_FLAG) {
        ctx.ui?.notify?.(
          "Usage: /deslop [--comments] <file, directory or pattern> or /deslop code [base]",
          "info",
        );
        return;
      }
      const [mode, base, ...extra] = path.split(/\s+/);
      if (mode === "code" && extra.length === 0) {
        const report = await reviewBranch(
          (cmd, argv, opts) => pi.exec(cmd, argv, opts),
          ctx.cwd,
          base,
        );
        ctx.ui?.notify?.(report, "info");
        return;
      }
      pi.sendUserMessage(rewriteTask(path), { deliverAs: "followUp" });
    },
  });

  pi.on("session_start", async () => {
    resetDeslopState(state);
  });

  // A new prompt is a new budget: the notes are per file, per request.
  pi.on("input", async () => {
    resetDeslopState(state);
  });

  pi.on("tool_result", async (event, ctx) => {
    const settings = deslopSettings(ctx);
    if (!settings.enabled) return;
    const note = await observeEdit(
      state,
      {
        toolName: event?.toolName,
        input: event?.input,
        isError: event?.isError,
        cwd: ctx?.cwd,
      },
      { verify: settings.verify },
    );
    if (!note || !Array.isArray(event?.content)) return;
    return { content: [...event.content, { type: "text", text: note }] };
  });
}
