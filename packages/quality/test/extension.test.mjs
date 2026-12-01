import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCAL_READ } from "../../../shared/tool-annotations.mjs";
import quality from "../index.ts";

function setup({ git = true, source = "main.go\0", scanner } = {}) {
  const commands = new Map();
  const tools = new Map();
  const messages = [];
  const notes = [];
  const calls = [];
  quality({
    registerCommand: (name, definition) => commands.set(name, definition),
    registerTool: (definition) => tools.set(definition.name, definition),
    exec: async (cmd, args) => {
      calls.push(cmd);
      if (cmd === "git")
        return { code: git ? 0 : 128, stdout: args.includes("rev-parse") ? "/repo\n" : source };
      if (scanner) return scanner(cmd, args);
      return { code: 2, stdout: "", stderr: "incomplete fixture scan" };
    },
    sendUserMessage: (text, options) => messages.push({ text, options }),
  });
  const ctx = { cwd: "/repo/sub", ui: { notify: (text, level) => notes.push({ text, level }) } };
  return {
    run: (args = "") => commands.get("quality").handler(args, ctx),
    scanTool: (signal) => tools.get("quality_scan").execute("id", {}, signal, undefined, ctx),
    tools,
    messages,
    notes,
    calls,
    ctx,
  };
}

test("/quality executes both scans and queues repository-wide cleanup even when scans fail", async () => {
  const h = setup();
  await h.run();
  assert.deepEqual(h.calls, ["git", "git", "crap", "deadwood"]);
  assert.equal(h.messages.length, 1);
  assert.deepEqual(h.messages[0].options, { deliverAs: "followUp" });
  assert.match(
    h.messages[0].text,
    /Inspect the whole repository, not just the current diff or comments\./,
  );
  assert.match(h.messages[0].text, /incomplete fixture scan/);
  assert.equal(h.notes[0].level, "warning");
  assert.match(h.notes[0].text, /crap: error \(exit 2\)/);
});

test("no repository and invalid arguments do not start a cleanup", async () => {
  for (const invalid of [false, true]) {
    const h = setup({ git: false });
    await h.run(invalid ? "--fix" : "");
    assert.equal(h.messages.length, 0);
    assert.equal(h.notes.length, 1);
    assert.match(
      h.notes[0].text,
      invalid ? /Usage: \/quality/ : /Skipped: no readable Git repository/,
    );
  }
});

test("unsupported CLI languages still get native lint cleanup, with explicit scan gaps", async () => {
  const h = setup({ source: "main.py\0" });
  await h.run();
  assert.deepEqual(h.calls, ["git", "git"]);
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0].text, /Skipped: no supported JS\/TS, Go, Rust or Lua source files/);
});

test("scan-only shows scanner failures and language gaps without dispatching edits", async () => {
  const failed = setup();
  await failed.run("--scan");
  assert.deepEqual(failed.calls, ["git", "git", "crap", "deadwood"]);
  assert.match(failed.notes[0].text, /crap: error \(exit 2\)/);
  assert.deepEqual(failed.messages, []);
  const unsupported = setup({ source: "main.py\0" });
  await unsupported.run("--scan");
  assert.match(unsupported.notes[0].text, /Skipped: no supported/);
  assert.deepEqual(unsupported.messages, []);
});

test("an aborted scan does not queue another agent turn", async () => {
  const h = setup();
  h.ctx.signal = AbortSignal.abort();
  await h.run();
  assert.equal(h.messages.length, 0);
});

test("registers a deferred LOCAL_READ quality_scan tool that returns structured findings without sendUserMessage", async () => {
  const finding = { file: "main.go", name: "doWork", score: 42 };
  const h = setup({
    scanner: (cmd) =>
      cmd === "crap"
        ? {
            code: 1,
            stdout: JSON.stringify({
              v: 1,
              ok: false,
              summary: { files: 1, functions: 1 },
              findings: [finding],
            }),
            stderr: "",
          }
        : {
            code: 0,
            stdout: JSON.stringify({
              v: 1,
              ok: true,
              complete: true,
              summary: { files: 1 },
              findings: [],
            }),
            stderr: "",
          },
  });

  const tool = h.tools.get("quality_scan");
  assert.ok(tool);
  assert.equal(tool.exposure, "deferred");
  assert.deepEqual(tool.annotations, LOCAL_READ);

  const result = await h.scanTool();
  assert.deepEqual(h.calls, ["git", "git", "crap", "deadwood"]);
  assert.deepEqual(h.messages, []);
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /crap: findings \(exit 1\)/);
  assert.match(result.content[0].text, /deadwood: passed \(exit 0\)/);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(result.structuredContent.root, "/repo");
  assert.deepEqual(result.structuredContent.checks[0].findings, [finding]);
  assert.deepEqual(result.structuredContent.checks[0].summary, { files: 1, functions: 1 });
  assert.deepEqual(result.details, result.structuredContent);
});

test("quality_scan reports unsupported languages and scanner errors without sendUserMessage", async () => {
  const unsupported = setup({ source: "main.py\0" });
  const skipped = await unsupported.scanTool();
  assert.deepEqual(unsupported.messages, []);
  assert.match(skipped.content[0].text, /Skipped: no supported/);
  assert.equal(skipped.structuredContent.ok, false);
  assert.deepEqual(skipped.structuredContent.checks, []);

  const failed = setup();
  const errored = await failed.scanTool();
  assert.deepEqual(failed.messages, []);
  assert.match(errored.content[0].text, /crap: error \(exit 2\)/);
  assert.equal(errored.structuredContent.checks[0].status, "error");
});
