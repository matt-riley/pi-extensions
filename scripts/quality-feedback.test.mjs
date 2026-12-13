import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { countFeedback } from "./quality-feedback.mjs";

test("saved misses replay by result ID and original Codemode index, not today's runner shortlist", () => {
  const entries = [];
  const message = (id, fields) => entries.push({ type: "message", id, message: fields });
  message("task", { role: "user", timestamp: "2026-03-01" });
  message("call", {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        name: "bash",
        id: "run",
        arguments: { command: "bash scripts/check.sh" },
      },
    ],
  });
  message("result", { role: "toolResult", toolName: "bash", toolCallId: "run", isError: false });
  const bash = (command, status) => ({ name: "bash", arguments: { command }, status });
  message("batch", {
    role: "toolResult",
    toolName: "codemode",
    isError: true,
    nestedCalls: {
      calls: [
        { name: "read", status: "ok" },
        bash("dotnet test", "ok"),
        bash("dotnet test --list-tests | tail -1", "ok"),
        bash("npm run smoke:custom", "error"),
        bash("npm run smoke:custom", "unfinished"),
        bash("npm run smoke:custom", "ok"),
      ],
    },
  });
  entries.push({ id: "gate", type: "custom_message", customType: "done-gate" });
  entries.push({
    id: "saved",
    type: "custom",
    customType: "quality-feedback",
    data: {
      v: 1,
      task: "task",
      gate: "no-check",
      missed: ["result", "batch:1", "batch:2", "batch:3", "batch:4"],
    },
  });
  const report = { months: {}, suggestions: {} };
  countFeedback(
    report,
    entries.map((entry) => JSON.stringify(entry)),
    null,
    null,
  );
  assert.deepEqual(report.months, {
    "2026-03": {
      "gate:no-check": 1,
      "check:now-recognized": 1,
      "test:now-recognized": 1,
      "test:still-missed": 1,
    },
  });
});

test("feedback counts tasks by month, replays saved misses and infers older outcomes without showing text", (t) => {
  const dir = mkdtempSync(join(import.meta.dirname, "feedback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = [];
  function add(id, fields, parentId = entries.at(-1)?.id ?? null) {
    entries.push({ id, parentId, ...fields });
  }
  const user = (id, month, content) =>
    add(id, {
      type: "message",
      timestamp: `2026-${month}-05T00:00:00Z`,
      message: { role: "user", content },
    });
  function bash(id, command) {
    add(`call-${id}`, {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
      },
    });
    add(id, {
      type: "message",
      message: { role: "toolResult", toolName: "bash", toolCallId: id, isError: false },
    });
  }
  const gate = { type: "custom_message", customType: "done-gate" };
  user("a", "01", "secret request");
  bash("1", "npm run smoke");
  bash("2", "npm run smoke:custom secret");
  add("g", gate);
  add("saved", {
    type: "custom",
    customType: "quality-feedback",
    data: { v: 1, task: "a", gate: "aborted", missed: ["1", "2"] },
  });
  add("abandoned", { type: "message", message: { role: "user", content: "I prefer secret" } });
  add("other", gate, "saved");
  user("b", "02", "I prefer short replies secret");
  bash("env", "CI=1 rtk npm run smoke:custom secret");
  bash("quoted", "echo 'secret; npm test'");
  add("g2", gate);
  bash("3", "npm test");
  user("c", "02", "I prefer bullets secret");
  user("d", "03", "another secret request");
  bash("4", "npm run smoke:custom");
  bash("5", "npm run smoke:custom");
  add("g3", gate);
  add("saved2", {
    type: "custom",
    customType: "quality-feedback",
    data: { v: 1, task: "d", gate: "no-check", missed: ["4", "5"] },
  });
  writeFileSync(
    join(dir, "secret.jsonl"),
    entries.map((e) => JSON.stringify(e)).join("\n") + "\n{bad",
  );
  const output = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "mine-transcripts.mjs"), "--feedback", "--all", "--dir", dir],
    { encoding: "utf8" },
  );
  assert.doesNotMatch(output, /secret/);
  const report = JSON.parse(output);
  assert.deepEqual(report.months, {
    "2026-01": { "gate:aborted": 1, "check:now-recognized": 1, "check:still-missed": 1 },
    "2026-02": { "gate:check-passed": 1, "correction:preference": 2, "check:possible-miss": 1 },
    "2026-03": { "gate:no-check": 1, "check:still-missed": 1 },
  });
  assert.deepEqual(report.recurring, { "check:still-missed": 2, "correction:preference": 2 });
  assert.match(report.suggestions["check:still-missed"], /regression/);
  assert.match(report.suggestions["correction:preference"], /preference/);
});
