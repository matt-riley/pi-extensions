import assert from "node:assert/strict";
import { test } from "node:test";
import quality from "../index.ts";

function session() {
  const branch = [];
  let settled;
  quality({
    registerCommand() {},
    registerTool() {},
    on(name, handler) {
      if (name === "agent_settled") settled = handler;
    },
    appendEntry(customType, data) {
      branch.push({ type: "custom", customType, data });
    },
  });
  const message = (id, role, content, fields) =>
    branch.push({ type: "message", id, message: { role, content, ...fields } });
  return {
    branch,
    user: (id, text) => message(id, "user", [{ type: "text", text }]),
    gate: () => branch.push({ type: "custom_message", customType: "done-gate", content: "secret" }),
    bash(id, command, isError) {
      message(`call-${id}`, "assistant", [
        { type: "toolCall", id, name: "bash", arguments: { command } },
      ]);
      message(id, "toolResult", "secret output", { toolName: "bash", toolCallId: id, isError });
    },
    settle: (aborted = false) =>
      settled({ aborted }, { sessionManager: { getBranch: () => branch } }),
    rows: () =>
      branch.filter((entry) => entry.customType === "quality-feedback").map((entry) => entry.data),
  };
}

test("nested bash results use the individual status, never the outer script outcome", async () => {
  const s = session();
  const nested = (id, commands) =>
    s.branch.push({
      type: "message",
      id,
      message: {
        role: "toolResult",
        toolName: "codemode",
        isError: false,
        nestedCalls: {
          calls: commands.map(([command, status]) => ({
            name: "bash",
            arguments: { command },
            status,
          })),
        },
      },
    });
  s.user("a", "private");
  nested("b", [
    ["npm run smoke:local -- private", "ok"],
    ["npm run smoke:other", "error"],
  ]);
  s.gate();
  nested("c", [
    ["npm test", "error"],
    ["npm test", "unfinished"],
  ]);
  await s.settle();
  assert.deepEqual(s.rows(), [{ v: 1, task: "a", gate: "check-failed", missed: ["b:0"] }]);
});

test("settle records one text-free task outcome and only successful pre-nudge miss candidates", async () => {
  const s = session();
  s.user("a", "private request");
  s.bash("1", "npm run check", false);
  s.bash("2", "npm run smoke:local -- secret", false);
  s.bash("3", "npm run smoke:local", true);
  s.bash("4a", "rg test packages/check.mjs", false);
  s.gate();
  s.bash("4", "npm test", true);
  s.bash("5", "npm test", false);
  await s.settle();
  await s.settle();
  assert.deepEqual(s.rows(), [{ v: 1, task: "a", gate: "check-passed", missed: ["2"] }]);
});

test("corrections point back to the prior task, not the new task's gate", async () => {
  const s = session();
  s.user("a", "I prefer a small change");
  await s.settle();
  s.user("b", "No, you missed the tests for secret");
  s.gate();
  s.bash("6", "npm test", true);
  await s.settle();
  s.user("c", "I prefer shorter replies about secret");
  await s.settle();
  s.user("d", "No, you missed the lint rule");
  s.branch.at(-1).message.source = "extension";
  await s.settle();
  assert.deepEqual(s.rows(), [
    {
      v: 1,
      task: "b",
      correction: "verification",
      corrects: "a",
      gate: "check-failed",
      missed: [],
    },
    { v: 1, task: "c", correction: "preference", corrects: "b" },
  ]);
});

test("a previous pass, an unmatched result and a later task cannot satisfy a nudge", async () => {
  const s = session();
  s.user("a", "run it");
  s.bash("1", "npm test", false);
  s.gate();
  s.bash("2", "npm test", false);
  s.branch.at(-1).message.toolCallId = "1";
  await s.settle();
  s.user("b", "resume");
  s.gate();
  s.bash("3", "npm test", false);
  await s.settle(true);
  assert.deepEqual(s.rows(), [
    { v: 1, task: "a", gate: "no-check", missed: [] },
    { v: 1, task: "b", gate: "aborted", missed: [] },
  ]);
});
