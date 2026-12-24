// index.ts — pi extension: where a pull request stands.
//
// Registers:
//   watch_pr — one read of a PR's checks on its head commit, merge state and
//              unresolved review threads, with a verdict; optionally polls
//              while the only thing outstanding is a pending check
//
// It also watches PRs opened in the session and wakes the agent when one needs it
// (watcher.mjs). PI_PR_WATCH=off turns that off.
//
// Read-only: it never pushes, rebases, resolves a thread or merges. A last
// `verified:` line compares the session's newest verifier verdict with the
// PR's patch id; it sits outside the five verdicts, so `ready` stays GitHub's.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadPackageSettings } from "../../shared/package-settings.mjs";
import { messageText } from "../../shared/message-text.mjs";
import { isLoopActive, isReadOnlyMode } from "../../shared/mode-flags.mjs";
import { OPEN_READ } from "../../shared/tool-annotations.mjs";
import { ciEvidence } from "../../shared/ci-evidence.mjs";
import { latestVerdict, prPatchId, verifiedLine } from "../../shared/verdict.mjs";

import { assess, diagnosticReader, explainFailure, fetchSnapshot } from "./pr.mjs";
import { createPrWatcher, mergeTargets, openedPr, savedRecords } from "./watcher.mjs";

const GH_TIMEOUT_MS = 20_000;
const POLL_MS = 20_000;
const MAX_WAIT_S = 600;
const WATCH_ENTRY = "pr-watch";
const WATCH_SECONDS = 60;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    // One listener per poll otherwise accumulates on the tool's signal for the
    // whole wait (up to 30 at a 10-minute limit).
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** gh in the session's directory, or null on a non-zero exit. */
function ghReader(pi: ExtensionAPI, cwd: string) {
  return async (args: string[]) => {
    // exec takes no cwd, and gh has no -C: cd in a shell, as git -C does elsewhere.
    const r = await pi.exec("sh", ["-c", 'cd "$0" && exec gh "$@"', cwd, ...args], {
      timeout: GH_TIMEOUT_MS,
    });
    return r.code === 0 ? r.stdout : null;
  };
}

function installWatcher(pi: ExtensionAPI) {
  // A child's PR is its parent's to follow, and a child does not outlive its task.
  if (process.env.PI_SUBAGENT_CHILD === "1") return null;
  let session: ExtensionContext | undefined;
  const buildWatcher = (seconds: number) =>
    createPrWatcher({
      intervalMs: seconds * 1000,
      fetch: (url: string) => fetchSnapshot(ghReader(pi, session?.cwd ?? process.cwd()), url),
      // Busy, planning or looping: leave it for a later poll rather than queue it.
      free: () => session?.isIdle?.() === true && !isReadOnlyMode() && !isLoopActive(),
      wake: (content: string) =>
        pi.sendMessage(
          { customType: WATCH_ENTRY, content, display: true },
          { deliverAs: "followUp", triggerTurn: true },
        ),
      notify: (text: string) => session?.ui?.notify?.(text, "info"),
      status: (text: string | undefined) => session?.ui?.setStatus?.(WATCH_ENTRY, text),
      save: (record: unknown) => pi.appendEntry?.(WATCH_ENTRY, record),
    });

  const initial = loadPackageSettings("watchPr");
  let watcher: ReturnType<typeof createPrWatcher> | null = initial.enabled
    ? buildWatcher(initial.seconds ?? WATCH_SECONDS)
    : null;

  pi.on("session_start", (_event, ctx) => {
    watcher?.stop();
    const watchSettings = loadPackageSettings("watchPr", { env: process.env, ctx });
    watcher = watchSettings.enabled ? buildWatcher(watchSettings.seconds ?? WATCH_SECONDS) : null;
    // A one-shot `pi -p` run ends when it settles; there is nobody to wake.
    session = ctx?.hasUI ? ctx : undefined;
    if (!session || !watcher) return;
    watcher.restore(savedRecords(ctx.sessionManager?.getBranch?.() ?? [], WATCH_ENTRY));
  });
  pi.on("session_shutdown", () => {
    watcher?.stop();
    session = undefined;
  });
  pi.on("tool_result", (event) => {
    if (!session || !watcher || event?.toolName !== "bash" || event.isError) return;
    const url = openedPr(event.input?.command, messageText(event.content));
    if (url) watcher.opened(url);
    watcher.merging(mergeTargets(event.input?.command));
  });
  return watcher;
}

export default function piWatchPrExtension(pi: ExtensionAPI) {
  const watcher = typeof pi.on === "function" ? installWatcher(pi) : null;
  pi.registerTool({
    name: "watch_pr",
    label: "watch_pr",
    exposure: "deferred",
    annotations: OPEN_READ,
    description:
      "Where a pull request stands right now: checks on its head commit, merge conflicts or being behind base, " +
      "requested changes, unresolved review threads. Returns a verdict — needs-action, unknown, pending, ready or closed — " +
      "and the head SHA it applies to. With wait_seconds it polls while only pending checks remain. Read-only; " +
      "'ready' is not authority to merge.",
    promptSnippet:
      "watch_pr(pr?, wait_seconds?): checks, merge state and unresolved threads for a PR's head commit, with a verdict",
    promptGuidelines: [
      "When taking a PR to merge, call watch_pr after every push, fix what it lists, rebase if it says behind, and stop when it says ready or closed. Unknown means evidence is incomplete, not ready.",
    ],
    parameters: Type.Object({
      pr: Type.Optional(
        Type.String({
          description: "PR number, URL or branch. Defaults to the current branch's PR.",
        }),
      ),
      explain_failure: Type.Optional(
        Type.Boolean({
          description:
            "Include a head-matched diagnostic for the first failed check (default false).",
        }),
      ),
      wait_seconds: Type.Optional(
        Type.Integer({
          minimum: 0,
          maximum: MAX_WAIT_S,
          description: "Poll up to this long while the verdict is pending (default 0: one read).",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = ctx.cwd ?? process.cwd();
      const exec = ghReader(pi, cwd);
      const deadline = Date.now() + (params?.wait_seconds ?? 0) * 1000;
      for (;;) {
        const snap = await fetchSnapshot(exec, params?.pr);
        if ("error" in snap) {
          return { content: [{ type: "text", text: snap.error }], isError: true };
        }
        const { verdict, lines } = assess(snap);
        if (verdict !== "pending" || Date.now() + POLL_MS > deadline || signal?.aborted) {
          watcher?.saw(snap);
          if (params?.explain_failure && verdict === "needs-action" && !signal?.aborted) {
            const evidence = await explainFailure(snap, diagnosticReader(cwd, signal));
            if (evidence) lines.push(evidence);
          }
          const recorded = latestVerdict(ctx?.sessionManager?.getBranch?.());
          const current = recorded ? await prPatchId(cwd, snap.pr) : null;
          lines.push(verifiedLine(recorded, current));
          return {
            content: [{ type: "text", text: `${verdict}\n${lines.join("\n")}` }],
            details: {
              verdict,
              pr: snap.pr.number,
              url: snap.pr.url,
              merge: snap.pr.mergeCommit?.oid,
              checks: snap.pr.statusCheckRollup?.length,
              state: snap.pr.state,
              review: snap.note ? undefined : snap.pr.reviewDecision,
              ci: snap.note ? undefined : ciEvidence(snap.pr),
              verification: {
                verdict: recorded?.verdict ?? "unknown",
                matchesPatch: recorded?.patchId && current ? recorded.patchId === current : null,
              },
            },
          };
        }
        await sleep(POLL_MS, signal);
      }
    },
  });
}
