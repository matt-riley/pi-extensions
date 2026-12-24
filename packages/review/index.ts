// index.ts — pi extension: semantic review of a change.
//
// Registers:
//   lint_change      — judge a staged/worktree change against the preferences
//                      AGENTS.md states as judgement calls, and check the
//                      Conventional Commit shape of a message in code
//   verify_findings  — check review findings against the diff they claim to
//                      be about, dropping the ones that quote code that is
//                      not there
//   blast_radius     — list the callers outside a diff of every definition it
//                      touches, and the ones no test mentions
//   change_health    — unified read-only pre-flight check: changed files, blast
//                      radius, affected tests, debug markers, and lowered-bar
//                      shortcuts (also available as `/preflight`)
//   rerun_findings   — rerun adversary repro commands through the bash tool and
//                      keep only the ones that still fail (rerun.mjs)
//
// All are advisory: they return text the agent reads, and none blocks a tool
// call. The Jev-backed ones are on demand, because a request on every edit would
// be paid for on changes nobody asked about. The change_health pass is local, so
// it also runs by itself before a run that edited code settles (settle.mjs).

import { realpath } from "node:fs/promises";
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadPackageSettings } from "../../shared/package-settings.mjs";
import { isLoopActive, isReadOnlyMode } from "../../shared/mode-flags.mjs";
import { repoRelativePath } from "../../shared/paths.mjs";
import { bindSystemOne } from "../../shared/systemone-session.mjs";
import { LOCAL_READ, OPEN_READ } from "../../shared/tool-annotations.mjs";

import { runRulesAdd, runRulesScaffold } from "./add-rule.mjs";
import { report as blastReport } from "./blast.mjs";
import { formatVerified, verifyFindings } from "./findings.mjs";
import { isTestFile, loadRepoImportGraph } from "./imports.mjs";
import { formatLint, lintChange } from "./lint.mjs";
import {
  formatPreflight,
  parsePreflightArgs,
  readWorktreeDiff,
  runPreflight,
  usableRef,
} from "./preflight.mjs";
import { installRerun } from "./rerun.mjs";
import { createSettleState, settleFindings, settleMessage } from "./settle.mjs";

import { installReviewView, reviewRows } from "./view.mjs";

import { saveResponse } from "./response.mjs";

const GIT_TIMEOUT_MS = 5_000;
/** The automatic check delays the end of a run, so a slow repository gets silence instead. */
const SETTLE_TIMEOUT_MS = 8_000;
const DIFF_ARGS = ["--no-color", "-U3"];
const BLAST_DIFF_ARGS = ["--no-color", "-U0", "--src-prefix=a/", "--dst-prefix=b/"];

const SCOPE_DESC =
  "What to judge: staged (default), worktree (unstaged), or range (a ref through the worktree).";
// A ref reaches `git diff` as an argument, so one starting with `-` would be read
// as an option (`--output=<file>` writes a file from a read-only tool).
const RANGE_REF_ERROR = "Rejected: scope=range needs a ref that does not start with '-'.";
const PREFLIGHT_SCOPE_DESC =
  "What to inspect: worktree (default: staged, unstaged and new untracked files, against HEAD), staged (index only), or range (everything since a ref, untracked files included).";

/** git, with a failure returned as null rather than thrown into a tool call. */
async function git(pi: ExtensionAPI, cwd: string, args: string[]): Promise<string | null> {
  const result = await pi.exec("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS });
  return result.code === 0 ? result.stdout : null;
}

function selector(scope: string, ref?: string): string[] | null {
  if (scope === "worktree") return ["diff"];
  if (scope === "range") return ref && usableRef(ref) ? ["diff", ref] : null;
  return ["diff", "--cached"];
}

function makeGitGrep(pi: ExtensionAPI, cwd: string) {
  return async (name: string): Promise<string[]> => {
    const hits = await git(pi, cwd, ["grep", "--untracked", "-l", "-w", "-F", "-e", name]);
    return hits ? hits.split("\n").filter(Boolean) : []; // exit 1 means no match
  };
}

async function safeLoadImportGraph(pi: ExtensionAPI, cwd: string) {
  try {
    return await loadRepoImportGraph({ cwd, exec: pi.exec });
  } catch {
    return null;
  }
}

async function executePreflight(
  pi: ExtensionAPI,
  cwd: string,
  scope: "worktree" | "staged" | "range",
  ref?: string,
) {
  if (scope === "range" && !usableRef(ref)) {
    return { error: RANGE_REF_ERROR };
  }
  const [diff, files] =
    scope === "staged"
      ? await Promise.all([
          git(pi, cwd, ["diff", "--cached", ...BLAST_DIFF_ARGS]),
          git(pi, cwd, ["diff", "--cached", "--name-only"]),
        ])
      : await readWorktreeDiff(cwd, scope === "range" ? ref : "HEAD", BLAST_DIFF_ARGS);
  if (diff === null || files === null) {
    return { error: "preflight failed: git could not read the change." };
  }
  const changedFiles = files.split("\n").filter(Boolean);
  const importGraph = changedFiles.length > 0 ? await safeLoadImportGraph(pi, cwd) : null;
  const result = await runPreflight({
    diff,
    changedFiles,
    grep: makeGitGrep(pi, cwd),
    importGraph,
    scope,
    ref: ref ?? null,
  });
  return { result, hasTests: [...(importGraph?.files ?? [])].some(isTestFile) };
}

/** Runs change_health by itself when a run that edited files is about to settle. */
function installSettleCheck(pi: ExtensionAPI) {
  // Children answer to their parent, which gets their edits through the event below.
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  let state = createSettleState();

  // Git reports real paths, and a session can be opened through a symlink.
  const noteEdits = async (cwd: string, paths: unknown[]) => {
    for (const raw of paths) {
      if (typeof raw !== "string") continue;
      const file = path.resolve(cwd, raw);
      const dir = await realpath(path.dirname(file)).catch(() => path.dirname(file));
      const rel = state.root && repoRelativePath(state.root, path.join(dir, path.basename(file)));
      if (rel) state.edited.add(rel);
    }
  };

  pi.on("session_start", () => {
    state = createSettleState();
  });

  // The commit a run starts from is the base, so work committed during the run is
  // still checked and an earlier run's commits are not.
  pi.on("before_agent_start", async (_event, ctx) => {
    if (!loadPackageSettings("review", { env: process.env, ctx }).changeCheck) return;
    const cwd = ctx?.cwd ?? process.cwd();
    const out = await git(pi, cwd, ["rev-parse", "--show-toplevel", "HEAD"]).catch(() => null);
    const [root, base] = out?.trim().split("\n") ?? [];
    Object.assign(state, { root: root || null, base: base || null, spoke: false });
    state.edited.clear();
  });

  pi.on("tool_result", async (event, ctx) => {
    if (!loadPackageSettings("review", { env: process.env, ctx }).changeCheck) return;
    if (!["edit", "write"].includes(event?.toolName) || event.isError) return;
    await noteEdits(ctx?.cwd ?? process.cwd(), [event.input?.path ?? event.input?.file_path]);
  });
  pi.events?.on?.("subagents:workspace_changed", (payload) => {
    if (!payload || typeof payload !== "object" || !("files" in payload)) return;
    const cwd = "cwd" in payload && typeof payload.cwd === "string" ? payload.cwd : process.cwd();
    if (Array.isArray(payload.files)) void noteEdits(cwd, payload.files);
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!loadPackageSettings("review", { env: process.env, ctx }).changeCheck) return;
    const done = event?.outcome === undefined || event.outcome === "completed";
    if (!done || state.spoke || !state.root || !state.base || state.edited.size === 0) return;
    if (isLoopActive() || isReadOnlyMode()) return;
    const entries = event?.entries ?? [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const checked = await Promise.race([
        executePreflight(pi, state.root, "range", state.base),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), SETTLE_TIMEOUT_MS);
        }),
      ]);
      if (!checked?.result || ctx?.signal?.aborted) return;
      // Done-gate runs first and may have listed some of the same debug tags.
      const said = entries.filter((entry) => entry?.customType === "done-gate");
      const findings = settleFindings(checked.result, state, {
        hasTests: checked.hasTests,
        alreadySaid: said.map((entry) => String(entry?.content ?? "")).join("\n"),
      });
      if (findings.length === 0) return;
      state.spoke = true;
      const content = settleMessage(findings, state);
      return {
        entries: [
          ...entries,
          { type: "custom_message", customType: "change-check", content, display: false },
        ],
        continue: true,
      };
    } catch {
      return; // A failed check must never disturb the end of a run.
    } finally {
      clearTimeout(timer);
    }
  });
}

export default function piReviewExtension(pi: ExtensionAPI) {
  bindSystemOne(pi, "review");
  installRerun(pi);
  installSettleCheck(pi);
  const openView = installReviewView(pi);
  pi.registerCommand("present", {
    description: "Compose and open an interactive answer (/present <question>)",
    handler: (args, ctx) => {
      const question = args.trim();
      if (!question) {
        ctx.ui?.notify?.("Usage: /present <question>", "info");
        return;
      }
      pi.sendUserMessage(
        "Answer this request using the present_response tool. Compose the answer from text, steps or tables. Include follow-up choices when useful. Summarise the result briefly in the conversation.\n\n" +
          question,
        { deliverAs: "followUp" },
      );
    },
  });
  const heading = Type.String({ minLength: 1, maxLength: 180 });
  const body = Type.String({ minLength: 1, maxLength: 1200 });
  pi.registerTool({
    name: "present_response",
    label: "Present response",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    exposure: "direct",
    promptSnippet:
      "Present structured findings or a choice of alternatives in an interactive pane.",
    promptGuidelines: [
      "When asked for website prototypes, write a distinct self-contained HTML file per option in the workspace. Include inline CSS and any inline JavaScript needed for requested interactions. Present all options together using prototypes. Wait for selection before implementing a winner.",
      "For research, use sourced measurements for charts and directed relationships for architecture diagrams when they clarify the answer.",
      "Use present_response when seeing alternatives together helps the user choose, or when comparing research measurements in a table makes the answer easier to understand. The user can ask in ordinary language.",
      "For routine implementation requests such as writing a test or fixing a bug, perform the work and report the result in the conversation. Open a pane only when the task calls for a visual comparison or a meaningful choice.",
    ],
    description:
      "Compose an interactive response and open it in a terminal-browser pane in interactive Pi. Mix paragraphs, numbered steps and tables in reading order. Offer optional follow-up prompts the reader can put in the Pi editor.",
    parameters: Type.Object({
      title: heading,
      prototypes: Type.Optional(
        Type.Array(
          Type.Object({
            name: heading,
            file: Type.String({
              description: "Workspace-relative path to a self-contained HTML prototype.",
              minLength: 1,
              maxLength: 512,
            }),
          }),
          { minItems: 1, maxItems: 8 },
        ),
      ),
      blocks: Type.Array(
        Type.Union([
          Type.Object({
            kind: Type.Union([Type.Literal("text"), Type.Literal("steps")]),
            heading,
            items: Type.Array(body, { minItems: 1, maxItems: 12 }),
          }),
          Type.Object({
            kind: Type.Literal("chart"),
            heading,
            unit: heading,
            source: body,
            points: Type.Array(Type.Object({ label: heading, value: Type.Number() }), {
              minItems: 1,
              maxItems: 30,
            }),
          }),
          Type.Object({
            kind: Type.Literal("diagram"),
            heading,
            edges: Type.Array(Type.Object({ from: heading, to: heading, label: heading }), {
              minItems: 1,
              maxItems: 12,
            }),
          }),
          Type.Object({
            kind: Type.Literal("table"),
            heading,
            columns: Type.Array(heading, { minItems: 1, maxItems: 6 }),
            rows: Type.Array(Type.Array(body, { minItems: 1, maxItems: 6 }), {
              minItems: 1,
              maxItems: 16,
            }),
          }),
        ]),
        { maxItems: 8 },
      ),
      followups: Type.Optional(Type.Array(heading, { maxItems: 5 })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const result = saveResponse(pi, params, ctx.cwd ?? process.cwd());
      if (!result.isError && ctx.mode === "tui") await openView("response", ctx);
      return result;
    },
  });
  pi.registerTool({
    name: "compare_designs",
    label: "Compare designs",
    exposure: "deferred",
    annotations: LOCAL_READ,
    description:
      "Present two to four implementation approaches for an interactive design comparison. Choose a table for short parallel trade-offs or cards for longer explanations. Saves the options for /view-design.",
    parameters: Type.Object({
      question: Type.String({ minLength: 1, maxLength: 300 }),
      layout: Type.Union([Type.Literal("table"), Type.Literal("cards")]),
      options: Type.Array(
        Type.Object({
          name: Type.String({ minLength: 1, maxLength: 120 }),
          benefit: Type.String({ minLength: 1, maxLength: 800 }),
          cost: Type.String({ minLength: 1, maxLength: 800 }),
        }),
        { minItems: 2, maxItems: 4 },
      ),
    }),
    async execute(_id, params) {
      pi.appendEntry("design-comparison", params);
      return {
        content: [
          {
            type: "text",
            text: [
              params.question,
              ...params.options.map(
                (option: { name: string; benefit: string; cost: string }) =>
                  `${option.name}: ${option.benefit} Trade-off: ${option.cost}`,
              ),
              "Open /view-design to choose an approach.",
            ].join("\n"),
          },
        ],
      };
    },
  });
  pi.registerCommand("rules", {
    description:
      "Add judgement rules under .agents/rules (/rules add compares against existing rules before saving; --scaffold adds a native lint check); /rules scaffold writes a lint-rule scaffold",
    handler: async (args, ctx) => {
      const text = String(args ?? "").trim();
      if (/^scaffold\b/.test(text)) {
        const result = runRulesScaffold({ args: text, repoRoot: ctx.cwd ?? process.cwd() });
        ctx.ui?.notify?.(result.message, result.ok ? "info" : "warning");
        return;
      }
      if (!text.startsWith("add")) {
        ctx.ui?.notify?.(
          "Usage: /rules add (prompts) or /rules add --name … --subject … --requirement … --purpose … [--scaffold <kind>] | /rules scaffold <kind> <rule-name> [--dir <target>]",
          "info",
        );
        return;
      }
      const result = await runRulesAdd({
        args: text,
        repoRoot: ctx.cwd ?? process.cwd(),
        ui: ctx.ui,
        signal: ctx.signal,
      });
      ctx.ui?.notify?.(result.message, result.ok ? "info" : "warning");
    },
  });
  pi.registerTool({
    name: "lint_change",
    label: "lint_change",
    exposure: "deferred",
    annotations: OPEN_READ,
    description:
      "Judge a staged or working-tree change against the repository's stated preferences — the ones a linter " +
      "cannot decide: more machinery than the problem needs, an abstraction nothing calls for, speculative " +
      "scaffolding, a reinvented dependency, scope creep, weak tests. With a commit message it also judges " +
      "whether the subject describes the diff, whether the change is one logical commit, and whether the " +
      "Conventional Commit type matches. The subject's mechanical shape (type, lowercase, punctuation) is checked " +
      "in code. Returns one line per suspected violation with its probability; advisory only. Requires " +
      "TYPESAFE_API_KEY.",
    promptSnippet:
      "lint_change(scope?, message?, task?): semantic preference and commit-message lint over a git diff, one line per finding with probability",
    promptGuidelines: [
      "Run lint_change on the staged diff before committing when the repo's conventions are prose rather than lint rules; treat its lines as findings to weigh, not a gate.",
      "Pass message when you are about to commit: it also checks that the subject describes the diff and that the change is a single concern.",
    ],
    parameters: Type.Object({
      scope: Type.Optional(
        Type.Union([Type.Literal("staged"), Type.Literal("worktree"), Type.Literal("range")], {
          description: SCOPE_DESC,
        }),
      ),
      ref: Type.Optional(
        Type.String({ description: "With scope=range: the base ref to diff from (e.g. main)." }),
      ),
      message: Type.Optional(
        Type.String({
          description:
            "The commit message about to be used; enables the subject and single-concern checks.",
        }),
      ),
      task: Type.Optional(
        Type.String({
          description:
            "What the user asked for. Enables the scope-creep check, which needs something to compare against.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = ctx.cwd ?? process.cwd();
      const scope = params?.scope ?? "staged";
      const base = selector(scope, params?.ref);
      if (!base) {
        return {
          content: [{ type: "text", text: RANGE_REF_ERROR }],
          isError: true,
        };
      }
      const [diff, files] = await Promise.all([
        git(pi, cwd, [...base, ...DIFF_ARGS]),
        git(pi, cwd, [...base, "--name-only"]),
      ]);
      if (diff === null || files === null) {
        return {
          content: [{ type: "text", text: "lint_change failed: git could not read the change." }],
          isError: true,
        };
      }
      if (!diff.trim()) {
        return {
          content: [
            {
              type: "text",
              text:
                scope === "staged"
                  ? "Nothing staged. Pass scope: worktree to judge unstaged changes."
                  : "No change to judge.",
            },
          ],
        };
      }
      const result = await lintChange({
        diff,
        files: files.split("\n").filter(Boolean),
        message: params?.message,
        task: params?.task,
        cwd,
        signal,
      });
      return { content: [{ type: "text", text: formatLint(result) }] };
    },
  });

  pi.registerTool({
    name: "verify_findings",
    label: "verify_findings",
    exposure: "deferred",
    annotations: OPEN_READ,
    description:
      "Check review findings against the diff they claim to be about. A finding that quotes code absent from the " +
      "diff is dropped without a judgment — a string comparison — and the rest are asked whether the diff shows " +
      "the defect and how serious it is. Returns the findings that hold, strongest first, with support and " +
      "severity, plus what was dropped and why. Use it after writing a review, before handing the findings to " +
      "someone who has to act on them. Requires TYPESAFE_API_KEY.",
    promptSnippet:
      "verify_findings(findings, diff?): drop findings whose quoted code is not in the diff, then rank the rest by support and severity",
    promptGuidelines: [
      "After producing review findings, run verify_findings on them so the ones reported are the ones the diff supports.",
      "Quote the exact code in each finding; a finding with a correct quotation is kept even when the judgment is uncertain.",
    ],
    parameters: Type.Object({
      findings: Type.Array(Type.String(), {
        description: "Review findings as written, one string each; at most 10.",
      }),
      diff: Type.Optional(
        Type.String({
          description:
            "The diff the findings are about. Defaults to git diff HEAD (staged and unstaged tracked changes).",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = ctx.cwd ?? process.cwd();
      const findings = Array.isArray(params?.findings) ? params.findings : [];
      if (findings.length === 0) {
        return {
          content: [{ type: "text", text: "Rejected: no findings to verify." }],
          isError: true,
        };
      }
      const diff = params?.diff ?? (await git(pi, cwd, ["diff", "HEAD", ...DIFF_ARGS])) ?? "";
      if (!String(diff).trim()) {
        return {
          content: [
            {
              type: "text",
              text: "No change to verify against. Pass the diff the findings describe.",
            },
          ],
        };
      }
      const result = await verifyFindings({ findings, diff, signal });
      pi.appendEntry("review-view", { rows: reviewRows(result, diff) });
      return { content: [{ type: "text", text: formatVerified(result) }] };
    },
  });

  pi.registerTool({
    name: "blast_radius",
    label: "blast_radius",
    exposure: "deferred",
    annotations: LOCAL_READ,
    description:
      "List what else a change could break. Finds every function, const or class the diff adds, removes or edits, " +
      "resolves TS/JS importing callers through the repository import graph (with git grep fallback for non-JS or " +
      "unresolved edges), and returns the caller files outside the diff plus any symbol no test file mentions. " +
      "It finds callers; it does not prove them safe — run the one check that does. No model call.",
    promptSnippet:
      "blast_radius(scope?, ref?): callers outside a diff of the definitions it touches, and symbols no test mentions",
    promptGuidelines: [
      "Run blast_radius before editing or committing a change to a shared helper, then run one command that exercises an outside caller.",
    ],
    parameters: Type.Object({
      scope: Type.Optional(
        Type.Union([Type.Literal("staged"), Type.Literal("worktree"), Type.Literal("range")], {
          description: SCOPE_DESC,
        }),
      ),
      ref: Type.Optional(
        Type.String({ description: "With scope=range: the base ref to diff from (e.g. main)." }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = ctx.cwd ?? process.cwd();
      const base = selector(params?.scope ?? "staged", params?.ref);
      if (!base) {
        return {
          content: [{ type: "text", text: RANGE_REF_ERROR }],
          isError: true,
        };
      }
      const diff = await git(pi, cwd, [...base, ...BLAST_DIFF_ARGS]);
      if (diff === null) {
        return {
          content: [{ type: "text", text: "blast_radius failed: git could not read the change." }],
          isError: true,
        };
      }
      if (!diff.trim()) return { content: [{ type: "text", text: "No change to inspect." }] };
      const importGraph = await safeLoadImportGraph(pi, cwd);
      const grep = makeGitGrep(pi, cwd);
      return {
        content: [{ type: "text", text: await blastReport(diff, grep, { importGraph }) }],
      };
    },
  });

  pi.registerCommand("preflight", {
    description:
      "Read-only pre-flight check: changed files, blast radius, affected tests, debug markers, and lowered-bar shortcuts (usage: /preflight [worktree|staged|<ref>])",
    handler: async (args, ctx) => {
      const parsed = parsePreflightArgs(args);
      if ("error" in parsed) {
        ctx.ui?.notify?.(parsed.error, "warning");
        return;
      }
      const { result, error } = await executePreflight(
        pi,
        ctx.cwd ?? process.cwd(),
        parsed.scope,
        parsed.ref,
      );
      if (error || !result) {
        ctx.ui?.notify?.(error ?? "preflight failed.", "warning");
        return;
      }
      ctx.ui?.notify?.(formatPreflight(result), result.status === "clean" ? "info" : "warning");
    },
  });

  pi.registerTool({
    name: "change_health",
    label: "change_health",
    exposure: "deferred",
    annotations: LOCAL_READ,
    description:
      "Unified read-only pre-flight health check for a diff. In one local pass (no edits, no model calls), " +
      "reports changed files, blast_radius callers/importers via the TS/JS import graph, affected test files, " +
      "leftover [DEBUG- markers, and lowered-bar shortcuts (.skip(, .only(, @ts-ignore, @ts-expect-error, " +
      "bare eslint-disable/oxlint-disable without a reason) as a checklist with status clean or attention.",
    promptSnippet:
      "change_health(scope?, ref?): read-only pre-flight checklist of changed files, blast radius, affected tests, debug markers, and lowered-bar shortcuts",
    promptGuidelines: [
      "Run change_health before committing or opening a PR to check callers, affected tests, leftover debug markers, and test shortcuts in one pass.",
    ],
    parameters: Type.Object({
      scope: Type.Optional(
        Type.Union([Type.Literal("worktree"), Type.Literal("staged"), Type.Literal("range")], {
          description: PREFLIGHT_SCOPE_DESC,
        }),
      ),
      ref: Type.Optional(
        Type.String({ description: "With scope=range: the base ref to diff from (e.g. main)." }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = ctx.cwd ?? process.cwd();
      const scope = params?.scope ?? "worktree";
      const { result, error } = await executePreflight(pi, cwd, scope, params?.ref);
      if (error || !result) {
        return {
          content: [{ type: "text", text: error ?? "change_health failed." }],
          isError: true,
        };
      }
      return { content: [{ type: "text", text: formatPreflight(result) }] };
    },
  });
}
