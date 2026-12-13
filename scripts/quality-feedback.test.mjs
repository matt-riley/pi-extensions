import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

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
  add("g2", gate);
  bash("3", "npm test");
  user("c", "02", "I prefer bullets secret");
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
    "2026-02": { "gate:check-passed": 1, "correction:preference": 2 },
  });
  assert.match(report.suggestions["check:still-missed"], /regression/);
  assert.match(report.suggestions["correction:preference"], /preference/);
});
