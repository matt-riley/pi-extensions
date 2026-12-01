// index.ts — pi extension: docs-drift.
//
// `/docs-drift [--json] [--working-tree] [--base <ref>] [path...]` and the
// deferred `docs_drift` tool say, for each README, `docs/` page and
// AGENTS.md-style file, whether the code it describes changed after the doc's last
// commit (and optionally in the working tree or since a base ref). The doc is
// mapped to code by the paths and identifiers it mentions (and its own directory,
// for a README), and judged by git state alone: `stale`, `current`, or
// `can't tell` when it cannot map the doc or trust the history.
// Deterministic: no model, no key, no network. Read-only: it writes nothing.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { piExec } from "../../shared/exec.mjs";
import { findRepoRoot, normalizeRel } from "../../shared/inventory.mjs";
import { LOCAL_READ } from "../../shared/tool-annotations.mjs";
import { checkDocs, formatJson, formatText } from "./stale.mjs";

const USAGE = "Usage: /docs-drift [--json] [--working-tree] [--base <ref>] [path...]";

function parseArgs(raw: string) {
  const words = String(raw ?? "")
    .split(/\s+/)
    .filter(Boolean);
  let json = false;
  let workingTree = false;
  let base: string | undefined;
  const prefixes: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === "--json") {
      json = true;
    } else if (word === "--working-tree") {
      workingTree = true;
    } else if (word === "--base") {
      const next = words[++i];
      if (!next || next.startsWith("-")) return { error: USAGE };
      base = next;
    } else if (word.startsWith("--base=")) {
      const value = word.slice("--base=".length);
      if (!value) return { error: USAGE };
      base = value;
    } else if (word.startsWith("-")) {
      return { error: USAGE };
    } else {
      prefixes.push(normalizeRel(word));
    }
  }
  return { json, workingTree, base, prefixes, error: null };
}

export default function piDocsDriftExtension(pi: ExtensionAPI) {
  const exec = piExec(pi);

  const run = async (
    ctx: ExtensionContext,
    opts: { prefixes?: string[]; workingTree?: boolean; base?: string },
  ) => {
    const { root } = await findRepoRoot(ctx.cwd ?? process.cwd(), exec);
    return checkDocs({
      exec,
      root,
      readFile: (rel: string) => readFile(join(root, rel), "utf8").catch(() => null),
      prefixes: opts.prefixes ?? [],
      workingTree: Boolean(opts.workingTree),
      base: opts.base,
    });
  };

  pi.registerCommand("docs-drift", {
    description:
      "Say which docs describe code that changed after their last commit (usage: /docs-drift [--json] [--working-tree] [--base <ref>] [path...])",
    handler: async (args, ctx) => {
      const parsed = parseArgs(args);
      if (parsed.error) {
        ctx.ui?.notify?.(parsed.error, "info");
        return;
      }
      const result = await run(ctx, parsed);
      if (result.error) {
        ctx.ui?.notify?.(`docs-drift: ${result.error}`, "warning");
        return;
      }
      const text = parsed.json ? formatJson(result) : formatText(result);
      ctx.ui?.notify?.(text, result.summary.stale > 0 ? "warning" : "info");
    },
  });

  pi.registerTool({
    name: "docs_drift",
    label: "docs_drift",
    exposure: "deferred",
    annotations: LOCAL_READ,
    description:
      "Read-only check of whether READMEs, docs/ pages and AGENTS.md-style files are older than the code " +
      "they describe. By default checks committed git history; pass workingTree: true to flag docs referencing " +
      "modified or untracked code files before committing, and optional base (e.g. origin/main) to scope " +
      "committed drift to changes since that ref. Deterministic and read-only.",
    parameters: Type.Object({
      paths: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Optional repo-relative file or directory paths to limit which docs are checked.",
        }),
      ),
      workingTree: Type.Optional(
        Type.Boolean({
          description:
            "Include uncommitted staged, unstaged and untracked working-tree changes so affected docs are flagged before committing.",
        }),
      ),
      base: Type.Optional(
        Type.String({
          description:
            "Optional git ref (for example origin/main) to scope committed drift to changes since that ref.",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const prefixes = Array.isArray(params?.paths)
        ? params.paths
            .filter((p: unknown): p is string => typeof p === "string" && p.trim() !== "")
            .map(normalizeRel)
        : [];
      const result = await run(ctx, {
        prefixes,
        workingTree: Boolean(params?.workingTree),
        base:
          typeof params?.base === "string" && params.base.trim() ? params.base.trim() : undefined,
      });
      if (result.error) {
        return {
          content: [{ type: "text", text: `docs-drift: ${result.error}` }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: formatText(result) }],
        details: result,
        structuredContent: result,
      };
    },
  });
}
