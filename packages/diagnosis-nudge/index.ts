// index.ts — pi extension: the diagnosis-check reminder.
//
// When a tool call fails, a wrong-but-plausible root cause is about to be
// written down. tool_result handlers cannot inject messages, but they can patch
// the result the model is about to read, so the reminder rides along with the
// failure itself — the only moment it can still change the next action.
//
// Ordinary failures still only nudge. checkpoint.mjs separately gates mutations
// after two failed checks on revised trees; grep's non-zero exit cannot arm it.
//
// When a TypeSafe key is reachable, the failure is also classified: a code bug
// reported as "retry after the flake" is the expensive version of this mistake,
// and an output carrying a credential must not be quoted again. The judgment
// is strictly best effort — it is awaited only so it can ride on the same
// result, it takes its own deadline, and every failure of it is simply no
// classification.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { findRepoRoot } from "../../shared/inventory.mjs";
import { installCheckpoint } from "./checkpoint.mjs";
import { agentDirForEnv, createEnvFactsRuntime } from "./env-facts.mjs";
import { loadPackageSettings } from "../../shared/package-settings.mjs";
import { messageText } from "../../shared/message-text.mjs";
import { bindSystemOne } from "../../shared/systemone-session.mjs";
import { resolveApiKey } from "../../shared/systemone-config.mjs";
import { appendNudge, createNudgeState, observeToolResult, resetNudgeState } from "./nudge.mjs";
import {
  isTriageEcho,
  judgeFailure,
  memoKeyFor,
  rememberTriage,
  shouldTriage,
  timeoutAdvice,
  triageText,
} from "./triage.mjs";

/** Off means off: anything but a yes leaves the deterministic nudge alone. */
function triageEnabled(env = process.env, ctx?: ExtensionContext) {
  if (!loadPackageSettings("diagnosisNudge", { env, ctx }).triage) {
    return false;
  }
  try {
    // No key, no request: selection is skipped rather than attempted and lost.
    return Boolean(resolveApiKey(env));
  } catch {
    return false;
  }
}

/** The part of a tool call worth judging: what it tried to do. */
function actionOf(input) {
  if (!input || typeof input !== "object") {
    return typeof input === "string" ? input : "";
  }
  for (const key of ["command", "path", "file_path", "pattern", "query", "url"]) {
    if (typeof input[key] === "string" && input[key]) {
      return input[key];
    }
  }
  try {
    return JSON.stringify(input);
  } catch {
    return "";
  }
}

export default function piDiagnosisNudgeExtension(pi: ExtensionAPI) {
  bindSystemOne(pi, "diagnosis-nudge");
  const envFacts = createEnvFactsRuntime({
    getAgentDir: () => agentDirForEnv(),
    findRepoRoot,
    exec: (cmd, args, opts) => pi.exec(cmd, args, opts),
  });
  installCheckpoint(pi, { envFacts });
  const state = createNudgeState();

  pi.on("session_start", async (_event, ctx) => {
    resetNudgeState(state);
    await envFacts.onSessionStart(ctx);
  });

  pi.on("tool_call", (event) => {
    envFacts.onToolCall(event);
  });

  pi.on("tool_result", async (event, ctx) => {
    const isError = event?.isError === true;
    const outcome = observeToolResult(state, { toolName: event?.toolName, isError });
    const parts: string[] = [];
    if (outcome.nudge && outcome.text) {
      parts.push(outcome.text);
    }
    if (outcome.stallText) {
      parts.push(outcome.stallText);
    }

    let original: string | undefined;
    const echo = isError && isTriageEcho(state, event);
    const timeout = isError && !echo ? timeoutAdvice(messageText(event?.content, "\n")) : null;
    if (timeout) {
      parts.unshift(timeout);
      original = messageText(event.content, "\n");
    }
    if (isError && !echo && triageEnabled(process.env, ctx)) {
      const output = messageText(event?.content);
      const key = memoKeyFor({ toolName: event?.toolName, output });
      if (shouldTriage(state, key)) {
        const judged = await judgeFailure({
          toolName: event?.toolName,
          action: actionOf(event?.input),
          cwd: ctx?.cwd ?? process.cwd(),
          output,
        });
        // The time limit is already explained; only a leaked secret is left to report.
        const line = triageText(timeout ? { ...judged, failureClass: null } : judged);
        if (line) {
          // The class goes first: it decides whether the next action is a
          // retry at all, which the diagnosis nudge assumes.
          parts.unshift(line);
          original = messageText(event.content, "\n");
        }
      }
    }

    const factLine = await envFacts.onToolResult(event, ctx);
    if (factLine) parts.push(factLine);
    if (parts.length === 0) {
      if (isError) rememberTriage(state, event, messageText(event.content, "\n"));
      return;
    }
    const content = appendNudge(event?.content, parts.join("\n"));
    if (original !== undefined) rememberTriage(state, event, messageText(content, "\n"), original);
    return { content };
  });
}
