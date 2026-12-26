// transcript-formats.mjs — read Pi, Claude Code and Codex session files alike.
//
// Each tool writes JSONL, but only some "user" records are words the user typed:
// the rest are tool results, injected context, notifications and other agents.
// Everything that decides that is here, so the miner sees one kind of message.

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { messageText } from "../shared/message-text.mjs";

const home = (...parts) => path.join(homedir(), ...parts);
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || home(".claude");
const codexHome = () => process.env.CODEX_HOME || home(".codex");

/** Where each agent keeps its sessions. */
export const ROOTS = {
  pi: () => [home(".pi", "agent", "sessions")],
  claude: () => [path.join(claudeHome(), "projects")],
  codex: () => [path.join(codexHome(), "sessions"), path.join(codexHome(), "archived_sessions")],
};
export const AGENTS = Object.keys(ROOTS);

// Text the apps add to a user message. A pasted block stays: the user chose to send it.
const INJECTED =
  /<(system-reminder|ci-monitor-event|side-sessions-event|create-pr-command|task-notification|agent-message|artifact-view-context|local-command-\w+|command-message|bash-(?:input|stdout|stderr)|environment_context|user_instructions)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;
const NOT_TYPED =
  /^(?:\[Request interrupted by user|This session is being continued from a previous)/;

// Codex sends the answers to its questions as JSON, question included.
const QUESTION_REPLY =
  /<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>/g;

function answers(body) {
  try {
    return JSON.parse(body)
      .map((item) => item.answer)
      .filter((answer) => typeof answer === "string")
      .join("\n");
  } catch {
    return body;
  }
}

function typedText(raw) {
  const text = raw
    .replace(INJECTED, " ")
    // A slash command is kept as it was typed.
    .replace(/<command-name>([\s\S]*?)<\/command-name>/g, " $1 ")
    .replace(/<command-args>([\s\S]*?)<\/command-args>/g, " $1 ")
    // Codex lists attached files first, under a heading of its own.
    .replace(/(?<![\s\S])\s*# [\s\S]*?^## My request(?: for Codex)?:[ \t]*$/m, " ")
    .replace(QUESTION_REPLY, (_all, body) => answers(body))
    .replace(/\s+/g, " ")
    .trim();
  return NOT_TYPED.test(text) ? "" : text;
}

const isoTime = (raw) => (typeof raw === "number" ? new Date(raw).toISOString() : (raw ?? ""));
const human = (origin) => origin === undefined || origin?.kind === "human";

/** Fields every reader returns; `call` and `result` are only for showing context. */
const record = (role, text, over = {}) => ({ role, text, id: null, ts: "", ...over });
const callText = (name, input) =>
  `${name}(${typeof input === "string" ? input : JSON.stringify(input)})`;

function readPi(entry, session) {
  if (entry.type === "session") {
    if (typeof entry.cwd === "string") session.cwd = entry.cwd;
    return null;
  }
  const { message } = entry;
  if (entry.type !== "message" || !message) return null;
  const calls = Array.isArray(message.content)
    ? message.content
        .filter((part) => part?.type === "toolCall")
        .map((part) => callText(part.name, part.arguments))
    : [];
  const text = messageText(message.content, "\n");
  return record(message.role, [text, ...calls].filter(Boolean).join("\n"), {
    id: entry.id ?? null,
    ts: isoTime(entry.timestamp ?? message.timestamp),
    tool: message.toolName,
    typed: message.role === "user" ? text.replace(/\s+/g, " ").trim() : "",
  });
}

function readClaude(entry, session) {
  if (typeof entry.cwd === "string") session.cwd = entry.cwd;
  const at = { id: entry.uuid ?? null, ts: isoTime(entry.timestamp) };
  // Typed while the agent was working: saved as an attachment, not as a user message.
  const queued = entry.type === "attachment" ? entry.attachment : null;
  if (queued?.type === "queued_command") {
    const text =
      typeof queued.prompt === "string" ? queued.prompt : messageText(queued.prompt, "\n");
    const typed =
      !entry.isSidechain && !queued.isMeta && human(queued.origin) ? typedText(text) : "";
    return record("user", text, { ...at, id: queued.source_uuid ?? at.id, typed });
  }
  if (!["user", "assistant"].includes(entry.type) || !entry.message) return null;
  const { content } = entry.message;
  const parts = Array.isArray(content) ? content : [];
  const results = parts.filter((part) => part?.type === "tool_result");
  if (results.length)
    return record(
      "toolResult",
      results.map((part) => messageText(part.content, "\n")).join("\n"),
      at,
    );
  const calls = parts
    .filter((part) => part?.type === "tool_use")
    .map((part) => callText(part.name, part.input));
  const text = messageText(content, "\n");
  const shown = [text, ...calls].filter(Boolean).join("\n");
  if (!shown) return null; // Thinking only.
  const typed =
    entry.type === "user" &&
    !entry.isMeta &&
    !entry.isSidechain &&
    !entry.isCompactSummary &&
    human(entry.origin)
      ? typedText(text)
      : "";
  return record(entry.type, shown, { ...at, typed });
}

const codexText = (content) =>
  typeof content === "string"
    ? content
    : (Array.isArray(content) ? content : []).map((part) => part?.text ?? "").join("\n");

function readCodex(entry, session) {
  const { payload } = entry;
  if (!payload) return null;
  const at = { id: payload.id ?? null, ts: isoTime(entry.timestamp) };
  if (entry.type === "session_meta") {
    // A forked file repeats the header of the session it came from; the first is its own.
    session.subagent ??=
      typeof payload.source === "object" ||
      !["user", undefined, null].includes(payload.thread_source);
  }
  if (entry.type === "session_meta" || entry.type === "turn_context") {
    if (typeof payload.cwd === "string") session.cwd = payload.cwd;
    return null;
  }
  // Codex also saves a user message as a response item, together with injected context.
  if (entry.type === "event_msg") {
    const item = payload.type === "item_completed" ? payload.item : null;
    if (item?.type !== "UserMessage" && payload.type !== "user_message") return null;
    // Older versions write `user_message`; a file that has both would count twice.
    if (item) session.items = true;
    else if (session.items) return null;
    const text = item ? codexText(item.content) : (payload.message ?? "");
    return record("user", text, {
      ...at,
      id: item?.id ?? null,
      typed: session.subagent ? "" : typedText(text),
    });
  }
  if (entry.type !== "response_item") return null;
  if (payload.type === "message")
    return payload.role === "assistant"
      ? record("assistant", codexText(payload.content), at)
      : null;
  if (payload.type?.endsWith("_call"))
    return record("assistant", callText(payload.name, payload.arguments ?? payload.input), at);
  if (payload.type?.endsWith("_call_output"))
    return record("toolResult", codexText(payload.output), { ...at, tool: payload.name });
  return null;
}

const READERS = { pi: readPi, claude: readClaude, codex: readCodex };

/** Which agent wrote a session file, from its first readable record. Unknown reads as Pi. */
export function detectAgent(lines) {
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === "session" || entry?.type === "message") return "pi";
    if (entry?.type === "session_meta" || entry?.payload) return "codex";
    if (entry?.sessionId) return "claude";
  }
  return "pi";
}

/** Read lines one at a time: each gives a record, or null for one that says nothing. */
export function transcriptReader(agent) {
  const session = { cwd: "" };
  return {
    session,
    read(line) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return null;
      }
      return entry && typeof entry === "object" ? READERS[agent](entry, session) : null;
    },
  };
}

// Records that can hold typed text or the session's directory. Most of a Codex file is
// neither, and parsing them all makes a large history slow.
const RELEVANT = {
  pi: ['"session"', '"user"'],
  claude: ['"type":"user"', '"queued_command"'],
  codex: ['"session_meta"', '"turn_context"', '"UserMessage"', '"user_message"'],
};

/** False only when the line cannot hold typed text, whatever its spacing. */
export function mayHoldTypedText(line, agent) {
  // Codex names the record first, and its lines run to megabytes: search only the start.
  const text = agent === "codex" ? line.slice(0, 1000) : line;
  return RELEVANT[agent].some((marker) => text.includes(marker));
}

/** Lines of a file without holding it in memory: a Codex session can pass V8's string limit. */
export function* readLines(file) {
  const fd = fs.openSync(file, "r");
  try {
    const decoder = new StringDecoder("utf8");
    const chunk = Buffer.allocUnsafe(1 << 20);
    let pieces = [];
    for (;;) {
      const size = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!size) break;
      const parts = decoder.write(chunk.subarray(0, size)).split("\n");
      if (parts.length === 1) {
        pieces.push(parts[0]);
        continue;
      }
      yield pieces.join("") + parts[0];
      for (let i = 1; i < parts.length - 1; i++) yield parts[i];
      pieces = [parts.at(-1)];
    }
    yield pieces.join("") + decoder.end();
  } finally {
    fs.closeSync(fd);
  }
}

export function sessionFiles(dir) {
  try {
    return (
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => path.join(entry.parentPath ?? entry.path ?? dir, entry.name))
        // Claude keeps what it told its subagents beside the session.
        .filter((file) => !file.split(path.sep).includes("subagents"))
    );
  } catch {
    return [];
  }
}
