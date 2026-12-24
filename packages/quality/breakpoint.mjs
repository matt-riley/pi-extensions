// breakpoint.mjs — the Jev breakpoint tidy-up suggestion (off by default).
//
// After a finished user turn that changed code, ask Jev whether the work is at
// a natural breakpoint, and if so suggest (never start) a tidy-up. The judgement
// is safe-compact's moment check, moved to shared/jev-moment.mjs unchanged.
// Plain .mjs so node --test covers it without a TS loader.

import { loadPackageSettings } from "../../shared/package-settings.mjs";
import { judgeMoment } from "../../shared/jev-moment.mjs";
import { askSystemOne } from "../../shared/systemone.mjs";

/** safe-compact's own cutoff: mid_flight or debugging at or above this is not settled. */
const BUSY_BELOW = 0.4;

const RECENT_MESSAGES = 8;
const FEATURE = "quality-breakpoint";
const EDIT_TOOLS = new Set(["edit", "write"]);

/** Opt-in: enable via quality.breakpoint in pi-extensions.json (or deprecated PI_QUALITY_BREAKPOINT). */
export function breakpointEnabled(env = process.env, ctx = undefined) {
  return loadPackageSettings("quality", { env, ctx }).breakpoint;
}

function breakpointSettings(env = process.env, ctx = undefined) {
  const settings = loadPackageSettings("quality", { env, ctx });
  return {
    threshold: settings.breakpointThreshold,
    cooldown: settings.breakpointCooldown,
  };
}

export function createBreakpointState() {
  return {
    turn: 0,
    lastNudgeTurn: null,
    judgedInput: false,
    baseline: null,
    baselinePending: null,
    edited: false,
  };
}

/** A new user input starts a new user turn: take the tree as it stands as the baseline. */
export function startUserTurn(state, snapshot) {
  state.judgedInput = false;
  state.edited = false;
  state.baselinePending = Promise.resolve()
    .then(snapshot)
    .catch(() => null)
    .then((value) => {
      state.baseline = value ?? null;
    });
  return state.baselinePending;
}

/** Fallback when the tree cannot be fingerprinted: a successful edit or write in this turn. */
export function noteToolResult(state, { toolName, isError } = {}) {
  if (EDIT_TOOLS.has(toolName) && isError !== true) state.edited = true;
}

function blockText(block) {
  if (typeof block === "string") return block;
  if (block?.type === "text") return block.text ?? "";
  if (block?.type === "toolCall") return `${block.name}(${JSON.stringify(block.arguments ?? {})})`;
  return "";
}

function messageText(message) {
  if (message?.role === "bashExecution") return `$ ${message.command}\n${message.output ?? ""}`;
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(blockText).filter(Boolean).join("\n");
  return "";
}

/** The last few messages of the run, as text, for Jev's `recent_activity`. */
function recentActivity(messages) {
  if (!Array.isArray(messages)) return "";
  return messages
    .slice(-RECENT_MESSAGES)
    .map((message) => {
      const text = messageText(message).trim();
      return text ? `${message?.role ?? "message"}: ${text}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function runOutcome(messages) {
  if (!Array.isArray(messages)) return undefined;
  return messages.findLast((message) => message?.role === "assistant")?.stopReason;
}

async function codeChanged(state, snapshot) {
  await state.baselinePending;
  const before = state.baseline?.fingerprint;
  const after = (
    await Promise.resolve()
      .then(snapshot)
      .catch(() => null)
  )?.fingerprint;
  if (before && after) return before !== after;
  return state.edited;
}

function inCooldown(state, cooldown) {
  return state.lastNudgeTurn !== null && state.turn - state.lastNudgeTurn < cooldown;
}

export const SUGGESTION_TEXT = [
  "Tidy-up suggestion: Jev judged this a natural breakpoint after code changed.",
  "If you want a tidy-up of the code changed this session, run /quality to start its cleanup workflow",
  "or /deslop code. This is only a suggestion; nothing has been changed.",
].join(" ");

/**
 * Decide whether to suggest a tidy-up after one agent_end.
 *
 * Counts one finished user turn per user input, however many low-level runs
 * (retries, follow-ups) Pi runs inside it. Never throws: any failure is "no
 * suggestion".
 *
 * @returns {Promise<{ suggest: boolean, reason: string, moment?: object }>}
 */
export async function evaluateBreakpoint(
  state,
  { messages, snapshot = async () => null, ask, signal, env = process.env, ctx } = {},
) {
  try {
    if (!breakpointEnabled(env, ctx)) return { suggest: false, reason: "off" };
    if (state.judgedInput) return { suggest: false, reason: "already-judged" };
    // An errored run may be retried by Pi inside the same user input; leave the
    // turn open so the retry's agent_end is the one judged.
    if (runOutcome(messages) === "error") return { suggest: false, reason: "run-failed" };
    state.judgedInput = true;
    state.turn += 1;
    if (runOutcome(messages) === "aborted") return { suggest: false, reason: "run-failed" };
    const { threshold, cooldown } = breakpointSettings(env, ctx);
    if (inCooldown(state, cooldown)) return { suggest: false, reason: "cooldown" };
    if (!(await codeChanged(state, snapshot))) return { suggest: false, reason: "no-code-change" };

    const moment = await judgeMoment({
      recentText: recentActivity(messages),
      // One Jev request; askSystemOne appends the jev-decision ledger entry.
      ask: (request) =>
        (ask ?? askSystemOne)({ ...request, feature: FEATURE, failurePolicy: "fail-open" }),
      signal,
    });
    // The tidy-up breakpoint: safe-compact's moment check says the work is
    // settled (both answers present, neither mid-change nor debugging), and the
    // `completed` answer passes the tunable threshold. safe-compact's
    // "switched gears" route is not used: at agent_end there is no next request.
    const settled =
      moment.midFlight !== null &&
      moment.midFlight < BUSY_BELOW &&
      moment.debugging !== null &&
      moment.debugging < BUSY_BELOW;
    const breakpoint = settled && moment.completed !== null && moment.completed >= threshold;
    if (!breakpoint) return { suggest: false, reason: "not-breakpoint", moment };
    state.lastNudgeTurn = state.turn;
    return { suggest: true, reason: "breakpoint", moment };
  } catch {
    // No key, timeout, Jev error, bad snapshot: fail open with no suggestion.
    return { suggest: false, reason: "unavailable" };
  }
}
