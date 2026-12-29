import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import agents from "../index.ts";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "prose-audit-cmd-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  });
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const commands = new Map();
  const notes = [];
  const messages = [];
  agents({
    registerCommand: (name, definition) => commands.set(name, definition),
    registerTool: () => {},
    on: () => {},
    sendUserMessage: (text) => messages.push(text),
  });
  const ctxWith = (extra) => ({
    cwd,
    ui: { notify: (text, level) => notes.push({ text, level }) },
    ...extra,
  });
  const run = (args, ctx) => commands.get("prose-audit").handler(args, ctx);
  return { cwd, agentDir, commands, notes, messages, ctxWith, run };
}

test("registers /prose-audit next to /agents", (t) => {
  const h = setup(t);
  assert.ok(h.commands.has("agents"));
  assert.match(h.commands.get("prose-audit").description, /report only/i);
});

test("fails closed with a clear error when getSystemPromptOptions is missing", async (t) => {
  const h = setup(t);
  writeFileSync(join(h.cwd, "AGENTS.md"), "- Never use `console.log` here.\n");
  await h.run("", h.ctxWith({}));
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0].level, "error");
  assert.match(h.notes[0].text, /getSystemPromptOptions is not available/);
  assert.match(h.notes[0].text, /Nothing was scanned/);
  assert.doesNotMatch(h.notes[0].text, /Enforceable/);
});

test("fails closed when getSystemPromptOptions throws or returns no file list", async (t) => {
  const h = setup(t);
  await h.run(
    "",
    h.ctxWith({
      getSystemPromptOptions: () => {
        throw new Error("stale instance");
      },
    }),
  );
  await h.run("", h.ctxWith({ getSystemPromptOptions: () => ({ cwd: h.cwd }) }));
  assert.deepEqual(
    h.notes.map((n) => n.level),
    ["error", "error"],
  );
  assert.match(h.notes[0].text, /stale instance/);
  assert.match(h.notes[1].text, /contextFiles/);
  assert.match(h.notes[1].text, /Nothing was scanned/);
});

test("reports pi's loaded files, labels user-level ones, and sends no model request", async (t) => {
  const h = setup(t);
  const user = join(h.agentDir, "AGENTS.md");
  const project = join(h.cwd, "AGENTS.md");
  writeFileSync(user, "- Explain the why behind each decision.\n");
  writeFileSync(project, "- Never use `console.log` here.\n- See `docs/gone.md` for details.\n");
  const before = [readFileSync(user, "utf8"), readFileSync(project, "utf8")];
  await h.run(
    "",
    h.ctxWith({
      getSystemPromptOptions: () => ({
        cwd: h.cwd,
        contextFiles: [
          { path: user, content: "" },
          { path: project, content: "" },
        ],
        skills: [],
      }),
    }),
  );
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0].level, "warning");
  const text = h.notes[0].text;
  assert.match(text, /Scanned 2 files \(1 project, 1 user-level\)/);
  assert.match(text, /AGENTS\.md:2 `docs\/gone\.md` does not exist/);
  assert.match(text, /AGENTS\.md:1 a banned construct/);
  assert.deepEqual(h.messages, [], "no prompt is sent to the model");
  assert.deepEqual([readFileSync(user, "utf8"), readFileSync(project, "utf8")], before);
});

test("takes no arguments: anything extra is a usage error and scans nothing", async (t) => {
  const h = setup(t);
  let asked = 0;
  await h.run("--fix", h.ctxWith({ getSystemPromptOptions: () => (asked++, { cwd: h.cwd }) }));
  assert.equal(asked, 0);
  assert.equal(h.notes[0].level, "error");
  assert.match(h.notes[0].text, /Usage: \/prose-audit/);
});

test("a getSystemPromptOptions error keeps its label; an error from the audit itself does not", async (t) => {
  const h = setup(t);
  await h.run(
    "",
    h.ctxWith({
      getSystemPromptOptions: () => {
        throw new Error("lookup broke");
      },
    }),
  );
  await h.run(
    "",
    h.ctxWith({
      getSystemPromptOptions: () => ({
        cwd: h.cwd,
        get contextFiles() {
          throw new Error("audit broke");
        },
        skills: [],
      }),
    }),
  );
  assert.deepEqual(
    h.notes.map((n) => n.level),
    ["error", "error"],
  );
  assert.match(h.notes[0].text, /getSystemPromptOptions failed: lookup broke/);
  assert.doesNotMatch(h.notes[1].text, /getSystemPromptOptions failed/);
  assert.match(h.notes[1].text, /prose-audit failed: audit broke/);
});
