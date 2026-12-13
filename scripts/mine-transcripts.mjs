#!/usr/bin/env node
// mine-transcripts.mjs — pull every user-authored message out of pi's session
// transcripts so a past conversation can be mined for repeated corrections.
//
//   node scripts/mine-transcripts.mjs                       # last 30 days, newest 300
//   node scripts/mine-transcripts.mjs --since 90 --limit 600
//   node scripts/mine-transcripts.mjs --project workv3 --json
//   node scripts/mine-transcripts.mjs --all
//   node scripts/mine-transcripts.mjs --feedback --all   # aggregate only, no text
//   node scripts/mine-transcripts.mjs --grep "virtuali[sz]ation"   # /recall: all history
//
// This is the deterministic half of /mine: extraction. Which sessions matter and
// which messages are corrections is judgment, so it stays with the agent.
// Read-only — it never writes to the sessions directory.

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { messageText } from "../shared/message-text.mjs";
import { countFeedback } from "./quality-feedback.mjs";

const SESSIONS_DIR = path.join(homedir(), ".pi", "agent", "sessions");
const MAX_TEXT = 400;

function positive(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseArgs(argv) {
  const opts = {
    dir: SESSIONS_DIR,
    sinceDays: 30,
    sinceExplicit: false,
    limit: 300,
    project: null,
    grep: null,
    json: false,
    context: null,
    line: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--all") {
      opts.sinceDays = Infinity;
      opts.sinceExplicit = true;
    } else if (arg === "--since") {
      opts.sinceDays = positive(argv[++i], opts.sinceDays);
      opts.sinceExplicit = true;
    } else if (arg === "--limit") opts.limit = positive(argv[++i], opts.limit);
    else if (arg === "--project") opts.project = argv[++i] ?? null;
    else if (arg === "--grep") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--grep requires a pattern");
      opts.grep = new RegExp(value, "i");
    } else if (arg === "--dir") opts.dir = argv[++i] ?? SESSIONS_DIR;
    else if (arg === "--context") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--context requires a source file");
      opts.context = value;
    } else if (arg === "--line") opts.line = Number(argv[++i]);
    else if (arg === "--json") opts.json = true;
    else if (arg === "--feedback") opts.feedback = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown flag: ${arg}`);
  }
  // A project or grep filter ignores the default window: an idle project or an
  // old topic would otherwise silently return nothing. Only --since narrows it.
  if ((opts.project || opts.grep) && !opts.sinceExplicit) opts.sinceDays = Infinity;
  if (opts.feedback && (opts.context || opts.grep))
    throw new Error("--feedback cannot be combined with --context or --grep");
  if (opts.line !== null && !opts.context) throw new Error("--line requires --context");
  if (opts.context && (!Number.isInteger(opts.line) || opts.line < 1)) {
    throw new Error("--context requires --line with a positive integer");
  }
  return opts;
}

// Pure: one transcript's raw JSONL lines -> that transcript's user messages,
// oldest first. Malformed lines are skipped. cwd tracks the session header.
export function extractUserMessages(lines, source = "") {
  const out = [];
  let cwd = "";
  for (const [index, line] of lines.entries()) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === "session") {
      cwd = typeof entry.cwd === "string" ? entry.cwd : cwd;
      continue;
    }
    const message = entry?.message;
    if (entry?.type !== "message" || message?.role !== "user") continue;
    const text = messageText(message.content, "\n").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const raw = entry.timestamp ?? message.timestamp;
    const ts = typeof raw === "number" ? new Date(raw).toISOString() : (raw ?? "");
    out.push({ ts, cwd, text, source, line: index + 1, id: entry.id ?? null });
  }
  return out;
}

export function formatMessage(event) {
  const text = event.text.length > MAX_TEXT ? `${event.text.slice(0, MAX_TEXT)}…` : event.text;
  const iso =
    typeof event.ts === "number" ? new Date(event.ts).toISOString() : String(event.ts ?? "");
  const date = iso.length >= 10 ? iso.slice(0, 10) : "unknown";
  const project = event.cwd ? path.basename(event.cwd) : "?";
  return `${date} [${project}] ${text}${event.source ? ` (${event.source}:${event.line}${event.id ? ` id=${event.id}` : ""})` : ""}`;
}

// Only requested candidates get context: at most 9 physical records, 1,200
// characters each. Include tool-call arguments, but never image/binary payloads.
export function extractContext(lines, line, source = "") {
  if (!Number.isInteger(line) || line < 1 || line > lines.length) {
    throw new Error("Context line is outside the transcript");
  }
  const result = [];
  for (let index = Math.max(0, line - 5); index < Math.min(lines.length, line + 4); index++) {
    let entry;
    try {
      entry = JSON.parse(lines[index]);
    } catch {
      continue;
    }
    if (entry?.type !== "message" || !entry.message) continue;
    const message = entry.message;
    const calls = Array.isArray(message.content)
      ? message.content
          .filter((part) => part?.type === "toolCall")
          .map((part) => `${part.name}(${JSON.stringify(part.arguments)})`)
          .join("\n")
      : "";
    const text = [messageText(message.content, "\n"), calls].filter(Boolean).join("\n");
    result.push({
      source,
      line: index + 1,
      id: entry.id ?? null,
      role: message.role,
      tool: message.toolName,
      candidate: index + 1 === line,
      text: text.slice(0, 1200),
      truncated: text.length > 1200,
    });
  }
  return result;
}

function sessionFiles(dir) {
  try {
    return fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => path.join(entry.parentPath ?? entry.path ?? dir, entry.name));
  } catch {
    return [];
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.context) {
    const lines = fs.readFileSync(opts.context, "utf8").split("\n");
    console.log(JSON.stringify(extractContext(lines, opts.line, opts.context), null, 2));
    return;
  }
  const cutoff = Number.isFinite(opts.sinceDays) ? Date.now() - opts.sinceDays * 86_400_000 : null;

  const events = [];
  const report = { months: {}, suggestions: {} };
  let sessions = 0;
  for (const file of sessionFiles(opts.dir).sort()) {
    if (cutoff !== null) {
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (stat.mtimeMs < cutoff) continue;
    }
    let lines;
    try {
      lines = fs.readFileSync(file, "utf8").split("\n");
    } catch {
      continue;
    }
    if (opts.feedback) {
      countFeedback(report, lines, opts.project, cutoff);
      continue;
    }
    const found = extractUserMessages(lines, file).filter(
      (event) =>
        (!opts.project || event.cwd.includes(opts.project)) &&
        (!opts.grep || opts.grep.test(event.text)),
    );
    if (found.length === 0) continue;
    sessions += 1;
    events.push(...found);
  }

  if (opts.feedback) {
    report.recurring = {};
    for (const key of Object.keys(report.suggestions)) {
      const tasks = Object.values(report.months).reduce((sum, month) => sum + (month[key] ?? 0), 0);
      if (tasks > 1) report.recurring[key] = tasks;
    }
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  events.sort((a, b) => {
    if (a.ts < b.ts) return -1;
    if (a.ts > b.ts) return 1;
    return 0;
  });
  const shown = events.slice(-opts.limit);

  if (opts.json) {
    console.log(JSON.stringify(shown, null, 2));
    return;
  }

  const window = [opts.project && `project ~ ${opts.project}`, opts.grep && `grep ${opts.grep}`]
    .filter(Boolean)
    .join(", ");
  let scope;
  if (window) scope = window;
  else if (cutoff === null) scope = "all sessions";
  else scope = `since ${new Date(cutoff).toISOString().slice(0, 10)}`;
  console.log(`# ${events.length} user messages across ${sessions} sessions (${scope})`);
  console.log(`# showing the newest ${shown.length}; widen with --limit, --since, or --all`);
  for (const event of shown) console.log(formatMessage(event));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
