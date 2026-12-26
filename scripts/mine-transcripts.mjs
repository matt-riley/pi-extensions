#!/usr/bin/env node
// mine-transcripts.mjs — pull every user-authored message out of Pi, Claude Code
// and Codex session transcripts so a past conversation can be mined for repeated corrections.
//
//   node scripts/mine-transcripts.mjs                       # last 30 days, newest 300
//   node scripts/mine-transcripts.mjs --since 90 --limit 600
//   node scripts/mine-transcripts.mjs --project workv3 --json
//   node scripts/mine-transcripts.mjs --agent claude,codex   # default: all three
//   node scripts/mine-transcripts.mjs --all
//   node scripts/mine-transcripts.mjs --feedback --all   # Pi only: aggregate, no text
//   node scripts/mine-transcripts.mjs --grep "virtuali[sz]ation"   # /recall: all history
//
// This is the deterministic half of /mine: extraction. Which sessions matter and
// which messages are corrections is judgment, so it stays with the agent.
// Read-only — it never writes to a sessions directory.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { countFeedback } from "./quality-feedback.mjs";
import {
  AGENTS,
  ROOTS,
  detectAgent,
  mayHoldTypedText,
  readLines,
  sessionFiles,
  transcriptReader,
} from "./transcript-formats.mjs";

const MAX_TEXT = 400;
const CONTEXT_LINES = 500;

function positive(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseArgs(argv) {
  const opts = {
    dir: null,
    agents: AGENTS,
    sinceDays: 30,
    sinceExplicit: false,
    limit: 300,
    project: null,
    grep: null,
    json: false,
    context: null,
    line: null,
  };
  let agentGiven = false;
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
    } else if (arg === "--dir") opts.dir = argv[++i] ?? null;
    else if (arg === "--agent") {
      const names = (argv[++i] ?? "").split(",");
      if (!names.every((name) => AGENTS.includes(name)))
        throw new Error(`--agent takes ${AGENTS.join(", ")}, or several joined by commas`);
      opts.agents = AGENTS.filter((name) => names.includes(name));
      agentGiven = true;
    } else if (arg === "--context") {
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
  if (agentGiven && opts.dir) throw new Error("--agent cannot be combined with --dir");
  // The feedback counts read done-gate's own records, which only Pi sessions have.
  if (opts.feedback) {
    if (agentGiven && opts.agents.join() !== "pi")
      throw new Error("--feedback reads Pi sessions only");
    opts.agents = ["pi"];
  }
  if (opts.line !== null && !opts.context) throw new Error("--line requires --context");
  if (opts.context && (!Number.isInteger(opts.line) || opts.line < 1)) {
    throw new Error("--context requires --line with a positive integer");
  }
  return opts;
}

// Pure: one transcript's raw JSONL lines -> that transcript's user messages,
// oldest first. Malformed lines are skipped. cwd tracks the session header.
export function extractUserMessages(lines, source = "", agent = "pi") {
  const out = [];
  const { read, session } = transcriptReader(agent);
  let line = 0;
  for (const raw of lines) {
    line++;
    if (!mayHoldTypedText(raw, agent)) continue;
    const found = read(raw);
    // Codex runs its reviewer and helper agents as sessions of their own.
    if (session.subagent) break;
    if (!found?.typed) continue;
    out.push({ ts: found.ts, cwd: session.cwd, text: found.typed, source, line, id: found.id });
  }
  return out;
}

export function formatMessage(event) {
  const text = event.text.length > MAX_TEXT ? `${event.text.slice(0, MAX_TEXT)}…` : event.text;
  const iso =
    typeof event.ts === "number" ? new Date(event.ts).toISOString() : String(event.ts ?? "");
  const date = iso.length >= 10 ? iso.slice(0, 10) : "unknown";
  // A Claude worktree has a made-up name; the repository above it is the project.
  const cwd = event.cwd?.replace(/\/\.claude\/worktrees\/.*$/, "");
  const project = [event.agent, cwd ? path.basename(cwd) : "?"].filter(Boolean).join(" ");
  return `${date} [${project}] ${text}${event.source ? ` (${event.source}:${event.line}${event.id ? ` id=${event.id}` : ""})` : ""}`;
}

// Only requested candidates get context: at most 9 records, 1,200 characters each.
// Include tool-call arguments, but never image/binary payloads. In a Pi file these are
// neighbouring lines; the others put bookkeeping between messages, which is skipped.
export function extractContext(lines, line, source = "", agent = detectAgent(lines)) {
  if (!Number.isInteger(line) || line < 1 || line > lines.length) {
    throw new Error("Context line is outside the transcript");
  }
  const { read } = transcriptReader(agent);
  const near = [];
  const from = agent === "pi" ? Math.max(0, line - 5) : 0;
  const to = agent === "pi" ? Math.min(lines.length, line + 4) : lines.length;
  let after = 0;
  for (let index = from; index < to && after < 4; index++) {
    const found = read(lines[index]);
    if (!found) continue;
    near.push({ ...found, line: index + 1 });
    if (index + 1 > line) after++;
    else if (near.length > 5) near.shift();
  }
  return near.map(({ id, role, tool, text, line: at }) => ({
    source,
    line: at,
    id,
    role,
    tool,
    candidate: at === line,
    text: text.slice(0, 1200),
    truncated: text.length > 1200,
  }));
}

/** The files to read, each with the agent that wrote it. */
function transcripts({ dir, agents }) {
  if (dir) return sessionFiles(dir).map((file) => ({ file, agent: detectAgent(firstLines(file)) }));
  return agents.flatMap((agent) =>
    ROOTS[agent]().flatMap((root) => sessionFiles(root).map((file) => ({ file, agent }))),
  );
}

function firstLines(file) {
  const lines = [];
  try {
    for (const line of readLines(file)) if (lines.push(line) >= 20) break;
  } catch {
    // An unreadable file is skipped when it is read.
  }
  return lines;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.context) {
    // Keep only the lines around the one asked for: a Codex file can be close to 1 GB.
    const lines = [];
    for (const line of readLines(opts.context)) {
      lines.push(lines.length + 1 < opts.line - CONTEXT_LINES ? "" : line);
      if (lines.length >= opts.line + CONTEXT_LINES) break;
    }
    const agent = detectAgent(firstLines(opts.context));
    console.log(JSON.stringify(extractContext(lines, opts.line, opts.context, agent), null, 2));
    return;
  }
  const cutoff = Number.isFinite(opts.sinceDays) ? Date.now() - opts.sinceDays * 86_400_000 : null;

  const events = [];
  const report = { months: {}, suggestions: {} };
  const sessions = {};
  // A resumed or forked session repeats the messages it started from.
  const seen = new Set();
  const files = transcripts(opts).sort((a, b) => (a.file < b.file ? -1 : 1));
  for (const { file, agent } of files) {
    if (cutoff !== null) {
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (stat.mtimeMs < cutoff) continue;
    }
    let found;
    try {
      if (opts.feedback) {
        if (agent === "pi") countFeedback(report, readLines(file), opts.project, cutoff);
        continue;
      }
      found = extractUserMessages(readLines(file), file, agent);
    } catch {
      continue;
    }
    found = found.filter(
      (event) =>
        (cutoff === null || !(Date.parse(event.ts) < cutoff)) &&
        (!opts.project || event.cwd.includes(opts.project)) &&
        (!opts.grep || opts.grep.test(event.text)),
    );
    if (found.length === 0) continue;
    const fresh = found.filter((event) => {
      const key = agent !== "pi" && event.id ? `${agent}:${event.id}` : null;
      if (key && seen.has(key)) return false;
      if (key) seen.add(key);
      return true;
    });
    if (fresh.length === 0) continue;
    sessions[agent] = (sessions[agent] ?? 0) + 1;
    for (const event of fresh) events.push({ ...event, agent });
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
  const counts = Object.entries(sessions).map(([agent, count]) => `${count} ${agent}`);
  console.log(
    `# ${events.length} user messages across sessions: ${counts.join(", ") || "none"} (${scope})`,
  );
  console.log(`# showing the newest ${shown.length}; widen with --limit, --since, or --all`);
  for (const event of shown) console.log(formatMessage(event));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
