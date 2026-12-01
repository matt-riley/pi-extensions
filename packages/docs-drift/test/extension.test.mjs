import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { LOCAL_READ } from "../../../shared/tool-annotations.mjs";
import docsDrift from "../index.ts";

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "docs-drift-ext-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  const put = (rel, text) => {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  put("src/a.mjs", "export const a = 1;\n");
  put("src/b.mjs", "export const b = 1;\n");
  put("docs/a.md", "Describes `src/a.mjs`.\n");
  put("docs/b.md", "Describes `src/b.mjs`.\n");
  put("docs/n.md", "Names nothing.\n");
  git("add", ".");
  git("commit", "-qm", "base");
  put("src/a.mjs", "export const a = 2;\n");
  git("commit", "-qam", "change a");

  const commands = new Map();
  const tools = new Map();
  const notes = [];
  const pi = {
    registerCommand: (name, definition) => commands.set(name, definition),
    registerTool: (definition) => tools.set(definition.name, definition),
    exec: async (cmd, args) => {
      try {
        const stdout = execFileSync(cmd, args, {
          encoding: "utf8",
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { code: 0, stdout, stderr: "" };
      } catch (error) {
        return { code: error.status ?? 1, stdout: "", stderr: String(error.stderr ?? "") };
      }
    },
  };
  docsDrift(pi);
  const ctx = { cwd, ui: { notify: (text, level) => notes.push({ text, level }) } };
  const call = (args) => commands.get("docs-drift").handler(args, ctx);
  const runTool = (params = {}) =>
    tools.get("docs_drift").execute("id", params, undefined, undefined, ctx);
  return { commands, tools, notes, call, runTool, put, git };
}

test("registers /docs-drift and a deferred LOCAL_READ docs_drift tool", (t) => {
  const { commands, tools } = setup(t);
  assert.ok(commands.has("docs-drift"));
  const tool = tools.get("docs_drift");
  assert.ok(tool);
  assert.equal(tool.exposure, "deferred");
  assert.deepEqual(tool.annotations, LOCAL_READ);
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
    "base",
    "paths",
    "workingTree",
  ]);
});

test("/docs-drift prints one status-first line per doc and warns when a doc is stale", async (t) => {
  const { call, notes } = setup(t);
  await call("");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, "warning");
  const lines = notes[0].text.split("\n");
  assert.match(lines[0], /^stale\tdocs\/a\.md\t/);
  assert.match(lines[1], /^current\tdocs\/b\.md\t/);
  assert.match(lines[2], /^can't tell\tdocs\/n\.md\t/);
});

test("/docs-drift --json prints parseable JSON", async (t) => {
  const { call, notes } = setup(t);
  await call("--json");
  assert.equal(JSON.parse(notes[0].text).docs[0].status, "stale");
});

test("/docs-drift with a path judges only the docs under it", async (t) => {
  const { call, notes } = setup(t);
  await call("docs/n.md");
  assert.match(notes[0].text, /^can't tell\tdocs\/n\.md\t/);
  assert.doesNotMatch(notes[0].text, /docs\/a\.md/);
  assert.equal(notes[0].level, "info");
});

test("/docs-drift --working-tree and --base flags work and invalid flags show usage", async (t) => {
  const { call, notes, put, git } = setup(t);
  git("tag", "fork-point");
  put("src/b.mjs", "export const b = 2;\n");

  await call("--working-tree --base fork-point");
  assert.equal(notes[0].level, "warning");
  assert.match(notes[0].text, /^current\tdocs\/a\.md\t/m);
  assert.match(notes[0].text, /^stale\tdocs\/b\.md\t.*src\/b\.mjs \(working tree\)/m);

  await call("--fix");
  assert.match(notes[1].text, /^Usage: \/docs-drift/);

  await call("--base");
  assert.match(notes[2].text, /^Usage: \/docs-drift/);
});

test("docs_drift tool returns concise text plus details and structuredContent", async (t) => {
  const { runTool, put, git } = setup(t);
  const committed = await runTool();
  assert.equal(committed.isError, undefined);
  assert.match(committed.content[0].text, /^stale\tdocs\/a\.md\t/m);
  assert.equal(committed.details.summary.stale, 1);
  assert.deepEqual(committed.structuredContent, committed.details);

  git("tag", "fork-point");
  put("src/b.mjs", "export const b = 2;\n");
  const scoped = await runTool({ paths: ["docs/b.md"], workingTree: true, base: "fork-point" });
  assert.equal(scoped.structuredContent.docs.length, 1);
  assert.equal(scoped.structuredContent.docs[0].path, "docs/b.md");
  assert.equal(scoped.structuredContent.docs[0].status, "stale");
  assert.equal(scoped.structuredContent.docs[0].changed[0].workingTree, true);

  const bad = await runTool({ base: "--bad" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /not a usable ref/);
});
