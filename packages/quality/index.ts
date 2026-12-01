import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { LOCAL_READ } from "../../shared/tool-annotations.mjs";
import { formatQuality, runQuality } from "./quality.mjs";
import { qualityPrompt } from "./workflow.mjs";

export default function piQualityExtension(pi: ExtensionAPI) {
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
