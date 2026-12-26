import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { extractContext, extractUserMessages, parseArgs } from "./mine-transcripts.mjs";
import { detectAgent, readLines, sessionFiles } from "./transcript-formats.mjs";

const line = (value) => JSON.stringify(value);
const texts = (lines, agent) => extractUserMessages(lines, "", agent).map((event) => event.text);

const claude = (content, over = {}) =>
  line({
    type: "user",
    message: { role: "user", content },
    uuid: "u1",
    timestamp: "2026-12-01T10:00:00.000Z",
    cwd: "/work/proj",
    sessionId: "s1",
    ...over,
  });
const queued = (prompt, over = {}) =>
  line({
    type: "attachment",
    attachment: { type: "queued_command", prompt, source_uuid: "q1", ...over },
    sessionId: "s1",
  });

const codex = (type, payload) => line({ timestamp: "2026-12-01T10:00:00.000Z", type, payload });
const meta = (over = {}) =>
  codex("session_meta", { cwd: "/work/film", source: "vscode", thread_source: "user", ...over });
const codexUser = (text, id = "c1") =>
  codex("event_msg", {
    type: "item_completed",
    item: { type: "UserMessage", id, content: [{ type: "text", text }] },
  });

test("Claude: keeps what the user typed, with its place and project", () => {
  assert.deepEqual(extractUserMessages([claude("fix  it\nplease")], "/s.jsonl", "claude"), [
    {
      ts: "2026-12-01T10:00:00.000Z",
      cwd: "/work/proj",
      text: "fix it please",
      source: "/s.jsonl",
      line: 1,
      id: "u1",
    },
  ]);
});

test("Claude: reads a record written with spaces after its colons", () => {
  const spaced = JSON.stringify(JSON.parse(claude("spaced out")), null, 1).replace(/\n\s*/g, " ");
  assert.match(spaced, /"type": "user"/);
  assert.deepEqual(texts([spaced], "claude"), ["spaced out"]);
});

test("Claude: drops tool results, injected text and other agents", () => {
  const lines = [
    claude([{ type: "tool_result", tool_use_id: "t", content: "output" }]),
    claude("skill body", { isMeta: true }),
    claude("subagent brief", { isSidechain: true }),
    claude("This session is being continued", { isCompactSummary: true }),
    claude("done", { origin: { kind: "task-notification" } }),
    claude("hello", { origin: { kind: "peer" } }),
    claude("<local-command-stdout>Set model</local-command-stdout>"),
    claude("<ci-monitor-event>PR 1 has comments</ci-monitor-event>"),
    claude("[Request interrupted by user]"),
    line({ type: "api-request-blob", message: { role: "user", content: "copy" }, sessionId: "s" }),
    line({ type: "assistant", message: { role: "assistant", content: "ok" }, sessionId: "s" }),
  ];
  assert.deepEqual(texts(lines, "claude"), []);
});

test("Claude: strips an injected block and keeps the words around it", () => {
  const lines = [
    claude("<system-reminder>\nworktree rules\n</system-reminder>\nstart on the parser", {
      origin: { kind: "human" },
    }),
    claude(
      "<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>PR 4</command-args>",
    ),
    claude('<pasted_content id="1">the log</pasted_content> why?'),
  ];
  assert.deepEqual(texts(lines, "claude"), [
    "start on the parser",
    "/review PR 4",
    '<pasted_content id="1">the log</pasted_content> why?',
  ]);
});

test("Claude: reads a message typed while the agent was working", () => {
  const lines = [
    queued("use the other branch", { origin: { kind: "human" } }),
    queued("task finished", { origin: { kind: "task-notification" } }),
    queued("report", { origin: { kind: "peer" }, isMeta: true }),
  ];
  const events = extractUserMessages(lines, "", "claude");
  assert.deepEqual(
    events.map(({ id, text }) => [id, text]),
    [["q1", "use the other branch"]],
  );
});

test("Codex: reads the user's messages once and follows the working directory", () => {
  const events = extractUserMessages(
    [
      meta(),
      codex("response_item", {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "# AGENTS.md instructions" }],
      }),
      codex("response_item", {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "lock the shot" }],
      }),
      codexUser("lock the shot"),
      codex("compacted", { replacement_history: [{ role: "user", content: "lock the shot" }] }),
      codex("turn_context", { cwd: "/work/other" }),
      codexUser("next one", "c2"),
      codex("event_msg", { type: "user_message", message: "next one" }),
    ],
    "",
    "codex",
  );
  assert.deepEqual(
    events.map(({ cwd, text, line: at, id }) => [cwd, text, at, id]),
    [
      ["/work/film", "lock the shot", 4, "c1"],
      ["/work/other", "next one", 7, "c2"],
    ],
  );
});

test("Codex: reads the older user_message event", () => {
  const lines = [meta(), codex("event_msg", { type: "user_message", message: "older" })];
  assert.deepEqual(texts(lines, "codex"), ["older"]);
});

test("Codex: skips the reviewer and helper agents", () => {
  for (const over of [
    { thread_source: "guardian_review" },
    { thread_source: undefined, source: { subagent: { other: "guardian" } } },
  ])
    assert.deepEqual(texts([meta(over), codexUser("review this action")], "codex"), []);
});

test("Codex: keeps the request below attached files, and answers without their questions", () => {
  const reply = JSON.stringify([
    { question: "Which town?", answer: "Guiseley" },
    { question: "When?", answer: "Friday" },
  ]);
  assert.deepEqual(
    texts(
      [
        meta(),
        codexUser(
          "# Files mentioned by the user:\n\n## a.jpg: /tmp/a.jpg\n\n## My request:\nuse A",
        ),
        codexUser(
          `<send_user_message_question_reply>\n${reply}\n</send_user_message_question_reply>`,
        ),
        codexUser("# Plan\nkeep this heading"),
      ],
      "codex",
    ),
    ["use A", "Guiseley Friday", "# Plan keep this heading"],
  );
});

test("context shows the turns around a message, past the bookkeeping between them", () => {
  const noise = Array.from({ length: 20 }, () => codex("event_msg", { type: "token_count" }));
  const lines = [
    meta(),
    codex("response_item", {
      type: "custom_tool_call",
      name: "exec",
      input: "npm test",
    }),
    ...noise,
    codex("response_item", {
      type: "custom_tool_call_output",
      output: [{ type: "input_text", text: "2 failed" }],
    }),
    ...noise,
    codexUser("fix those"),
  ];
  const context = extractContext(lines, lines.length, "/s.jsonl");
  assert.deepEqual(
    context.map(({ role, text, candidate }) => [role, text, candidate]),
    [
      ["assistant", "exec(npm test)", false],
      ["toolResult", "2 failed", false],
      ["user", "fix those", true],
    ],
  );
  const claudeContext = extractContext(
    [
      line({
        type: "assistant",
        sessionId: "s",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }],
        },
      }),
      claude([{ type: "tool_result", content: [{ type: "text", text: "a.txt" }] }]),
      claude("wrong folder"),
    ],
    3,
  );
  assert.deepEqual(
    claudeContext.map(({ role, text }) => [role, text]),
    [
      ["assistant", 'Bash({"command":"ls"})'],
      ["toolResult", "a.txt"],
      ["user", "wrong folder"],
    ],
  );
});

test("detectAgent tells the three formats apart", () => {
  assert.equal(detectAgent(["bad", line({ type: "session", cwd: "/x" })]), "pi");
  assert.equal(detectAgent([line({ type: "mode", sessionId: "s" })]), "claude");
  assert.equal(detectAgent([meta()]), "codex");
  assert.equal(detectAgent([]), "pi");
});

test("readLines splits like String.split across chunk edges; sessionFiles skips subagents", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "transcripts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "a.jsonl");
  // Two-byte characters at an odd offset put a chunk edge inside one of them.
  for (const text of [`x${"é".repeat(1_200_000)}\n\nlast`, "one\ntwo\n", ""]) {
    writeFileSync(file, text);
    assert.ok([...readLines(file)].join("\n") === text);
    assert.equal([...readLines(file)].length, text.split("\n").length);
  }
  mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
  writeFileSync(path.join(dir, "s1", "subagents", "b.jsonl"), "");
  assert.deepEqual(sessionFiles(dir), [file]);
});

test("--agent narrows the search and --feedback stays with Pi", () => {
  assert.deepEqual(parseArgs([]).agents, ["pi", "claude", "codex"]);
  assert.deepEqual(parseArgs(["--agent", "codex,claude"]).agents, ["claude", "codex"]);
  assert.deepEqual(parseArgs(["--feedback"]).agents, ["pi"]);
  assert.throws(() => parseArgs(["--agent", "cursor"]), /--agent takes pi, claude, codex/);
  assert.throws(() => parseArgs(["--agent"]), /--agent takes/);
  assert.throws(() => parseArgs(["--feedback", "--agent", "claude"]), /reads Pi sessions only/);
  assert.throws(() => parseArgs(["--agent", "pi", "--dir", "/x"]), /cannot be combined/);
});
