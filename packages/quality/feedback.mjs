import { CMD_START, isVerifyCommand } from "../../shared/check-command.mjs";
import { messageText } from "../../shared/message-text.mjs";
import { splitSegments } from "../../shared/shell-parse.mjs";

export const isUser = (entry) => entry.type === "message" && entry.message?.role === "user";

// A wider net than the actual parser. A hit is a replay candidate, not proof
// that the gate should have accepted the command or that it covered the edit.
const RUNNER = new RegExp(
  CMD_START +
    String.raw`(?:npm|npx|pnpm|yarn|bun|node|go|cargo|make|mise|deno|pytest|vitest|jest|rspec|oxlint|tsc|python3?|uv|\./(?:scripts|bin)/|\.pi/verify)\b`,
  "i",
);

function runnerFamily(command) {
  for (const segment of splitSegments(command)) {
    if (!RUNNER.test(segment.trimStart())) continue;
    const kind = family(segment);
    if (kind) return kind;
  }
  return null;
}

function family(command) {
  if (/\b(?:test|tests|pytest|jest|vitest|rspec)\b/i.test(command)) return "test";
  if (/\b(?:check|verify|smoke|typecheck|lint|oxlint|tsc|vet)\b/i.test(command)) return "check";
  return null;
}

function observeGate(entries, aborted, replay) {
  const checks = [];
  const pending = new Map();
  let gate;
  function observe(id, command, failed) {
    if (typeof command !== "string" || typeof failed !== "boolean") return;
    const recognized = isVerifyCommand(command);
    if (gate) {
      if (recognized) gate = failed ? "check-failed" : "check-passed";
    } else if (!failed && id) {
      // Saved IDs already identify candidates, even if the discovery heuristic changes.
      if (replay && !replay.has(id)) return;
      const kind = replay ? (family(command) ?? "check") : runnerFamily(command);
      if (kind) checks.push({ id, kind, recognized });
    }
  }
  for (const entry of entries) {
    if (entry.type === "custom_message" && entry.customType === "done-gate") {
      gate = "no-check";
      pending.clear();
    }
    const msg = entry.message;
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      for (const call of msg.content) {
        if (call?.type === "toolCall" && call.name === "bash" && call.id)
          pending.set(call.id, call.arguments?.command);
      }
    }
    if (msg?.role !== "toolResult") continue;
    if (msg.toolName === "codemode" && Array.isArray(msg.nestedCalls?.calls)) {
      for (const [i, call] of msg.nestedCalls.calls.entries()) {
        if (call?.name === "bash" && ["ok", "error"].includes(call.status))
          observe(entry.id && `${entry.id}:${i}`, call.arguments?.command, call.status === "error");
      }
    }
    if (msg.toolName !== "bash") continue;
    const command = pending.get(msg.toolCallId);
    pending.delete(msg.toolCallId);
    observe(entry.id, command, msg.isError);
  }
  return { gate: aborted ? "aborted" : gate, checks };
}

function correctionCandidate(entry) {
  if ((entry.source ?? entry.message.source) === "extension") return null;
  const text = messageText(entry.message.content).trim();
  if (/^(?:no[,!.]?\s+)?i (?:prefer|would prefer|want you to always)\b/i.test(text))
    return "preference";
  if (
    !/^(?:no[,!]|that['’]s (?:wrong|not)\b|i (?:asked|said|meant)\b|you (?:missed|forgot|didn['’]t|should have)\b)/i.test(
      text,
    )
  )
    return null;
  return family(text) ? "verification" : "review";
}

export function taskFeedback(entries, previous, aborted = false, replay) {
  const task = entries[0]?.id;
  if (!task) return null;
  const data = { v: 1, task };
  const correction = previous && correctionCandidate(entries[0]);
  if (correction) Object.assign(data, { correction, corrects: previous });
  if (!entries.some((e) => e.type === "custom_message" && e.customType === "done-gate"))
    return correction ? { data, checks: [] } : null;
  const { gate, checks } = observeGate(entries, aborted, replay);
  const missed = checks.filter((check) => !check.recognized).map((check) => check.id);
  return { data: { ...data, gate, missed }, checks };
}

export function recordFeedback(pi, event, ctx) {
  const branch = ctx.sessionManager.getBranch();
  const start = branch.findLastIndex(isUser);
  if (start < 0) return;
  const entries = branch.slice(start);
  if (entries.some((e) => e.type === "custom" && e.customType === "quality-feedback")) return;
  const previous = branch.findLast((entry, i) => i < start && isUser(entry));
  const feedback = taskFeedback(entries, previous?.id, event.aborted);
  if (feedback) pi.appendEntry("quality-feedback", feedback.data);
}
