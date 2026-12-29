// /agents [dir] asks the active agent to initialize or improve scoped guidance.
// Validate the destination first; inspection and edits use normal agent tools.
// /prose-audit reports on the instruction files pi loaded; it is read-only.
// /design-principles, /project-goals, and /empirical-research read project-owned
// .pi/principles.md and .pi/goals.json only in trusted projects and never edit them.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { isProjectTrusted, loadPackageSettings } from "../../shared/package-settings.mjs";
import {
  formatGoalsReport,
  formatPrinciplesReport,
  loadGoals,
  loadPrinciples,
} from "./core-files.mjs";
import { formatMeasureReport, measureGoals } from "./measure-goals.mjs";
import { agentDirFor, auditPromptFiles, formatReport } from "./prose-audit.mjs";
import { buildEmpiricalResearchPrompt } from "./research-prompt.mjs";
import { AGENTS_FILE, agentsPrompt } from "./scaffold.mjs";

/** Match case-insensitively so AGENTS.MD is improved rather than duplicated. */
async function findEntry(dir: string, name: string) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.find((entry) => entry.name.toLowerCase() === name) ?? null;
}

function label(cwd: string, path: string) {
  const shown = relative(cwd, path);
  return shown && !shown.startsWith("..") ? shown : path;
}

function loadAgentsSettings(cwd: string, ctx: ExtensionContext) {
  try {
    return { ok: true as const, settings: loadPackageSettings("agents", { cwd, ctx }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false as const, error: message };
  }
}

export default function piAgentsExtension(pi: ExtensionAPI) {
  const run = async (args: string, ctx: ExtensionContext) => {
    const cwd = ctx.cwd ?? process.cwd();
    const dir = resolve(cwd, String(args ?? "").trim() || ".");
    let target = dir;
    try {
      const info = await stat(dir).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!info) {
        ctx.ui?.notify?.(`agents: ${label(cwd, dir)}: no such directory`, "error");
        return;
      }
      if (!info.isDirectory()) {
        ctx.ui?.notify?.(`agents: ${label(cwd, dir)} is not a directory`, "error");
        return;
      }
      const override = await findEntry(dir, "agents.override.md");
      if (override) {
        ctx.ui?.notify?.(
          `agents: ${label(cwd, join(dir, override.name))} replaces AGENTS.md here; edit it instead`,
          "warning",
        );
        return;
      }
      const existing = await findEntry(dir, AGENTS_FILE.toLowerCase());
      const path = existing ? join(dir, existing.name) : join(dir, AGENTS_FILE);
      target = path;
      if (existing) await readFile(path, "utf8"); // Fail closed on unreadable or broken links.
      const resolvedTarget = existing ? await realpath(path) : path;
      pi.sendUserMessage(agentsPrompt({ dir, path, target: resolvedTarget }), {
        deliverAs: "followUp",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui?.notify?.(`agents: ${label(cwd, target)}: ${message}`, "error");
    }
  };

  const audit = async (args: string, ctx: ExtensionContext) => {
    const cwd = ctx.cwd ?? process.cwd();
    if (String(args ?? "").trim()) {
      ctx.ui?.notify?.("Usage: /prose-audit (takes no arguments)", "error");
      return;
    }
    let result;
    if (typeof ctx.getSystemPromptOptions !== "function") {
      result = {
        error: "getSystemPromptOptions is not available in this pi (it needs 1.8.0 or later)",
      };
    } else {
      const messageOf = (error: unknown) =>
        error instanceof Error ? error.message : String(error);
      let options;
      try {
        options = ctx.getSystemPromptOptions();
      } catch (error) {
        result = { error: `getSystemPromptOptions failed: ${messageOf(error)}` };
      }
      if (!result) {
        try {
          result = await auditPromptFiles(options, {
            agentDir: agentDirFor(),
            cwd,
          });
        } catch (error) {
          result = { error: `prose-audit failed: ${messageOf(error)}` };
        }
      }
    }
    const actionable = result.findings?.some((f: { group: string }) => f.group !== "keep");
    let level = "info";
    if (result.error) level = "error";
    else if (actionable || result.unreadable.length || result.refused.length) level = "warning";
    ctx.ui?.notify?.(formatReport(result, { cwd }), level);
  };

  const designPrinciples = async (args: string, ctx: ExtensionContext) => {
    const cwd = ctx.cwd ?? process.cwd();
    const sub = String(args ?? "").trim();
    if (sub) {
      ctx.ui?.notify?.("Usage: /design-principles (takes no arguments)", "error");
      return;
    }
    const result = loadPrinciples(cwd, ctx);
    ctx.ui?.notify?.(formatPrinciplesReport(result), result.ok ? "info" : "error");
  };

  const projectGoals = async (args: string, ctx: ExtensionContext) => {
    const cwd = ctx.cwd ?? process.cwd();
    const sub = String(args ?? "").trim();
    if (sub && sub !== "measure") {
      ctx.ui?.notify?.("Usage: /project-goals [measure]", "error");
      return;
    }
    const result = loadGoals(cwd, ctx);
    if (!result.ok) {
      ctx.ui?.notify?.(formatGoalsReport(result), "error");
      return;
    }
    if (sub !== "measure") {
      ctx.ui?.notify?.(formatGoalsReport(result), "info");
      return;
    }
    const loadedSettings = loadAgentsSettings(cwd, ctx);
    if (!loadedSettings.ok) {
      ctx.ui?.notify?.(`project-goals measure: ${loadedSettings.error}`, "error");
      return;
    }
    const measured = await measureGoals(result.goals, {
      cwd,
      timeoutMs: loadedSettings.settings.commandTimeoutMs,
    });
    const hasProblem = measured.some((m) => m.status !== "pass");
    ctx.ui?.notify?.(formatMeasureReport(measured), hasProblem ? "warning" : "info");
  };

  const empiricalResearch = async (args: string, ctx: ExtensionContext) => {
    const cwd = ctx.cwd ?? process.cwd();
    const ask = String(args ?? "").trim();
    if (!ask) {
      ctx.ui?.notify?.("Usage: /empirical-research <ask>", "error");
      return;
    }
    if (!isProjectTrusted(ctx)) {
      ctx.ui?.notify?.(
        "empirical-research: can't tell — project is not trusted; refusing to read .pi/principles.md or .pi/goals.json.",
        "error",
      );
      return;
    }
    const principlesResult = loadPrinciples(cwd, ctx);
    const goalsResult = loadGoals(cwd, ctx);
    if (!principlesResult.ok || !goalsResult.ok) {
      const reasons = [
        ...(principlesResult.ok ? [] : principlesResult.errors),
        ...(goalsResult.ok ? [] : goalsResult.errors),
      ];
      ctx.ui?.notify?.(
        `empirical-research: can't tell\n${reasons.map((r) => `- ${r}`).join("\n")}`,
        "error",
      );
      return;
    }
    const loadedSettings = loadAgentsSettings(cwd, ctx);
    if (!loadedSettings.ok) {
      ctx.ui?.notify?.(`empirical-research: can't tell — ${loadedSettings.error}`, "error");
      return;
    }
    pi.sendUserMessage(
      buildEmpiricalResearchPrompt({
        ask,
        principlesResult,
        goalsResult,
        settings: loadedSettings.settings,
      }),
      { deliverAs: "followUp" },
    );
  };

  pi.registerCommand("agents", {
    description: "Create or improve AGENTS.md in a directory: /agents [dir]",
    handler: run,
  });

  pi.registerCommand("prose-audit", {
    description:
      "Report which loaded AGENTS.md and skill instructions are dead, enforceable or prose (report only, no edits)",
    handler: audit,
  });

  pi.registerCommand("design-principles", {
    description:
      "Show and validate per-project .pi/principles.md (trusted projects only, read-only)",
    handler: designPrinciples,
  });

  pi.registerCommand("project-goals", {
    description:
      "Show, validate, or measure per-project .pi/goals.json: /project-goals [measure] (trusted projects only)",
    handler: projectGoals,
  });

  pi.registerCommand("empirical-research", {
    description:
      "Test an ask against .pi/principles.md and .pi/goals.json with a falsifying experiment: /empirical-research <ask>",
    handler: empiricalResearch,
  });
}
