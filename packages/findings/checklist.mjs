// checklist.mjs — audit findings as a Markdown checklist at .pi/runs/findings.md.
// index.ts owns pi wiring; this module owns the file and when to speak.
//
// The file is the only record, so a restart, a compaction or a new session can say
// what is left. Only the finding lines are rewritten: anything a person adds stays.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ensureRunsDir } from "../../shared/runs.mjs";

export const CHECKLIST = ".pi/runs/findings.md";
export const CLOSED = ["fixed", "skipped", "rejected"];

const TITLE = "# Audit findings\n\n";
const ITEM = /^- \[([ xX])\] (\d+)\. (.*)$/;
const OUTCOME = new RegExp(` — (${CLOSED.join("|")}): (.*)$`);
const MAX_LISTED = 10;

const checklistPath = (cwd) => join(cwd, CHECKLIST);
// One line each, and never the separator the outcome is written with.
const oneLine = (text) =>
  String(text ?? "")
    .replace(/\s+/g, " ")
    .replaceAll(" — ", " - ")
    .trim();

function parse(source) {
  const lines = source.split("\n");
  const items = [];
  for (const [line, raw] of lines.entries()) {
    const match = ITEM.exec(raw.trimEnd());
    if (!match) continue;
    const [, box, id, rest] = match;
    const outcome = OUTCOME.exec(rest);
    const closed = box !== " ";
    items.push({
      line,
      id: Number(id),
      text: outcome ? rest.slice(0, outcome.index) : rest,
      // A box a person ticked by hand has no outcome written after it.
      status: closed ? (outcome?.[1] ?? "fixed") : "open",
      note: closed ? (outcome?.[2] ?? "") : "",
    });
  }
  return { lines, items };
}

function render({ id, text, status, note }) {
  return status === "open" ? `- [ ] ${id}. ${text}` : `- [x] ${id}. ${text} — ${status}: ${note}`;
}

/** The findings on file for a folder, in order; empty when there is no checklist. */
export function readFindings(cwd) {
  try {
    return parse(readFileSync(checklistPath(cwd), "utf8")).items;
  } catch {
    return [];
  }
}

export const openFindings = (items) => items.filter((item) => item.status === "open");

/** Set the checklist aside under a dated name. Returns the new name, or null without one. */
export function archiveFindings(cwd, now = new Date()) {
  const file = checklistPath(cwd);
  if (!existsSync(file)) return null;
  const name = `findings-${now.toISOString().replace(/[:.]/g, "-")}.md`;
  renameSync(file, join(cwd, ".pi", "runs", name));
  return name;
}

/**
 * Add findings and record what happened to earlier ones. Nothing is written when any
 * update is wrong. `continuing` is false for a session's first use: a finished list
 * from before is then set aside rather than added to.
 * @returns {{items: object[], closed: number, added: number}}
 */
export function recordFindings(cwd, { add = [], update = [] }, { continuing = true, now } = {}) {
  const existing = readFindings(cwd);
  const startOver =
    !continuing && add.length > 0 && existing.length > 0 && openFindings(existing).length === 0;
  if (startOver && update.length === 0) archiveFindings(cwd, now);

  const file = checklistPath(cwd);
  const source = existsSync(file) ? readFileSync(file, "utf8") : TITLE;
  const { lines, items } = parse(source.endsWith("\n") ? source : `${source}\n`);
  let closed = 0;
  for (const change of update) {
    const item = items.find((candidate) => candidate.id === change.id);
    if (!item) throw new Error(`There is no finding ${change.id}. Nothing was saved.`);
    const note = oneLine(change.note);
    if (change.status !== "open" && !note)
      throw new Error(
        `Finding ${change.id} needs a note: what shows it is ${change.status}. Nothing was saved.`,
      );
    if (item.status === "open" && change.status !== "open") closed += 1;
    Object.assign(item, { status: change.status, note });
    lines[item.line] = render(item);
  }

  const known = new Set(items.map((item) => item.text.toLowerCase()));
  let added = 0;
  let id = Math.max(0, ...items.map((item) => item.id));
  for (const raw of add) {
    const text = oneLine(raw);
    if (!text || known.has(text.toLowerCase())) continue;
    known.add(text.toLowerCase());
    id += 1;
    added += 1;
    // The last line is the empty one after the final newline.
    lines.splice(-1, 0, render({ id, text, status: "open" }));
  }
  if (closed || added || update.length) {
    ensureRunsDir(cwd);
    writeFileSync(file, lines.join("\n"));
  }
  return { items: readFindings(cwd), closed, added };
}

/** "3 of 8 audit findings open", then the open ones. */
export function describeOpen(items) {
  const open = openFindings(items);
  if (items.length === 0) return "No audit findings are saved here.";
  if (open.length === 0) return `All ${items.length} audit findings are closed.`;
  const shown = open.slice(0, MAX_LISTED).map((item) => `${item.id}. ${item.text}`);
  if (open.length > MAX_LISTED) shown.push(`and ${open.length - MAX_LISTED} more`);
  return [`${open.length} of ${items.length} audit findings open:`, ...shown].join("\n");
}

/** Every finding with its outcome, for the agent. */
export function describeAll(items) {
  return items.length === 0
    ? describeOpen(items)
    : [`Saved in ${CHECKLIST}.`, ...items.map(render)].join("\n");
}

/** Whether a prompt is about an audit. A log line's `audit:` field is not. */
export function mentionsAudit(prompt) {
  return /\baudits?\b(?!:)/i.test(String(prompt ?? ""));
}

const RECORD =
  "If this prompt asks for an audit, save each finding with the `audit_findings` tool as you confirm it, small ones included, and report the whole list. Its answer is the list to report from.";
const CONTINUE = `Audit findings are still open in ${CHECKLIST}. Read them with the \`audit_findings\` tool before you say what is left, and record each one there as you close it.`;

/** The prompt section for a run, or null when the prompt has nothing to do with findings. */
export function findingsSection({ prompt, items, active }) {
  const audit = mentionsAudit(prompt);
  if (openFindings(items).length > 0 && (audit || active)) return CONTINUE;
  return audit ? RECORD : null;
}

export function createReminder() {
  return { closed: 0, edited: false, saidUntracked: false };
}

/** Note a use of the tool. New findings start a report, so edits before them do not count. */
export function observeRecord(reminder, { closed, added }) {
  reminder.closed += closed;
  reminder.saidUntracked = false;
  if (closed || added) reminder.edited = false;
}

/** Note edited files. A report written as Markdown is not work on the findings. */
export function observeEdits(reminder, paths) {
  if (paths.some((path) => typeof path === "string" && !/\.mdx?$/i.test(path)))
    reminder.edited = true;
}

/**
 * The reminder to send at a stop, or null. It needs progress since the last one: a
 * finding closed, or, once, edits that no finding was closed for. So an agent that
 * stops because it needs the user, or was asked for only some, is told once.
 */
export function takeReminder(reminder, items) {
  const open = openFindings(items);
  const untracked = reminder.edited && !reminder.saidUntracked;
  if (open.length === 0 || (reminder.closed === 0 && !untracked)) return null;
  if (reminder.closed === 0) reminder.saidUntracked = true;
  reminder.closed = 0;
  reminder.edited = false;
  return [
    describeOpen(items),
    "Record any you have already dealt with, using the `audit_findings` tool.",
    "Then carry on with the ones the user asked for.",
    "Stop only if the rest are outside that request or you need the user to decide something, and name the ones still open.",
    "Do not call the audit finished while any are open.",
  ].join("\n");
}
