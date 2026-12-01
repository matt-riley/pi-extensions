// index.ts — pi extension: emphasis.
//
// Replies you can scan: `[[Done]]`, `[[Failed]]` and `[[Needs you]]` become
// colored pills with icons, known headings and lead labels take an icon, and
// bold text, arrows and tree lines take theme colors. Display only: the stored
// message, copied text and exports keep the original Markdown.
//
// The rules that teach the agent to write pills travel with the renderer: a
// `reply_style` prompt section is added only in the terminal interface, the one
// mode that draws them. `ctx.hasUI` is also true in RPC mode, so this checks
// `ctx.mode`. No model call, no network.
//
// Tied to the collection (marks.mjs): a checked-claim pill written over edits
// done-gate saw no check cover is drawn as a question, and an inline code path
// missing under the cwd is marked. Extension messages and summaries are drawn
// too, without those marks.
//
// Adapted from pi-emphasis by John Lindquist (MIT); see emphasis.mjs.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { flagOff } from "../../shared/env-flag.mjs";
import { createPalette, decorate, replyGuidance } from "./emphasis.mjs";
import { createStaleLookup, replyMarks } from "./marks.mjs";

/** `PI_EMPHASIS=0` turns drawing and guidance off. */
const ENABLED_ENV = "PI_EMPHASIS";
/** `PI_EMPHASIS_GUIDANCE=0` keeps the drawing and adds no prompt section. */
const GUIDANCE_ENV = "PI_EMPHASIS_GUIDANCE";
/** `PI_EMPHASIS_EVIDENCE=0` draws claim pills as written, whatever done-gate saw. */
const EVIDENCE_ENV = "PI_EMPHASIS_EVIDENCE";
/** `PI_EMPHASIS_PATHS=0` checks no paths. */
const PATHS_ENV = "PI_EMPHASIS_PATHS";
const SECTION = "reply_style";
/** Surfaces drawn. pi before 1.5.1 ignores the option and offers only user, assistant and thinking. */
const SURFACES = ["assistant", "custom", "summary"];

export default function piEmphasisExtension(pi: ExtensionAPI) {
  let ui: ExtensionContext["ui"] | undefined;
  let cwd: string | undefined;
  let built: { theme: unknown; palette: any } | undefined;
  let enabledOverride: boolean | undefined;
  let guidanceOverride: boolean | undefined;
  const stale = createStaleLookup();

  const isEnabled = () => enabledOverride ?? !flagOff(process.env[ENABLED_ENV]);
  const isGuidanceEnabled = () =>
    isEnabled() && (guidanceOverride ?? !flagOff(process.env[GUIDANCE_ENV]));

  pi.on("session_start", async (_event, ctx) => {
    ui = ctx.mode === "tui" ? ctx.ui : undefined;
    cwd = ctx.cwd ?? process.cwd();
    built = undefined;
  });

  pi.on("before_agent_start", async (event) => {
    const sections = event.systemPromptOptions.sections;
    if (ui && isGuidanceEnabled()) {
      sections[SECTION] = replyGuidance();
    } else {
      delete sections[SECTION];
    }
  });

  pi.registerCommand("emphasis", {
    description: "Toggle emphasis rendering and guidance: /emphasis [on|off|guidance|status]",
    handler: async (args, ctx) => {
      const parts = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const sub = parts[0] ?? "status";
      if (sub === "status") {
        ctx.ui?.notify?.(
          `emphasis: rendering ${isEnabled() ? "on" : "off"}, guidance ${isGuidanceEnabled() ? "on" : "off"}`,
          "info",
        );
        return;
      }
      if (sub === "on") {
        enabledOverride = true;
        guidanceOverride = true;
        ctx.ui?.notify?.("emphasis: on (rendering on, guidance on)", "info");
        return;
      }
      if (sub === "off") {
        enabledOverride = false;
        ctx.ui?.notify?.("emphasis: off (rendering off, guidance off)", "info");
        return;
      }
      if (sub === "guidance") {
        const arg = parts[1];
        if (arg === "on") guidanceOverride = true;
        else if (arg === "off") guidanceOverride = false;
        else if (!arg)
          guidanceOverride = !(guidanceOverride ?? !flagOff(process.env[GUIDANCE_ENV]));
        else {
          ctx.ui?.notify?.("Usage: /emphasis [on|off|guidance [on|off]|status]", "warning");
          return;
        }
        ctx.ui?.notify?.(
          `emphasis: guidance ${isGuidanceEnabled() ? "on" : "off"} (rendering ${isEnabled() ? "on" : "off"})`,
          "info",
        );
        return;
      }
      ctx.ui?.notify?.("Usage: /emphasis [on|off|guidance [on|off]|status]", "warning");
    },
  });

  pi.registerMarkdownTransformer(
    (markdown, context) => {
      const theme = ui?.theme;
      if (!theme?.fg || !SURFACES.includes(context.messageType) || !isEnabled()) {
        return markdown;
      }
      // Rebuilt when the theme object changes, so /theme recolors new output.
      if (built?.theme !== theme) {
        built = {
          theme,
          palette: createPalette(theme, {
            boldColor: process.env.PI_EMPHASIS_COLOR || "mdLink",
            roundCaps: !flagOff(process.env.PI_EMPHASIS_ROUND_CAPS),
            icons: !flagOff(process.env.PI_EMPHASIS_PILL_ICONS),
          }),
        };
      }
      // Only the agent's own replies make claims about this run and this tree.
      const marks =
        context.messageType === "assistant"
          ? replyMarks(markdown, context, {
              cwd,
              stale,
              evidence: !flagOff(process.env[EVIDENCE_ENV]),
              paths: !flagOff(process.env[PATHS_ENV]),
            })
          : {};
      return decorate(markdown, built.palette, marks);
    },
    { messageTypes: SURFACES },
  );
}
