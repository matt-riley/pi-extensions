// The automatic change check, against real git repositories.

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { setLoopActive } from "../../../shared/mode-flags.mjs";
import extension from "../index.ts";

function repo(t, files) {
  // Left as tmpdir() gives it: on macOS that is a symlink, as a session cwd can be.
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-settle-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
  };
  const commit = () => {
    git("add", "-A");
    git("-c", "commit.gpgsign=false", "commit", "-m", "work");
  };
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  for (const [file, text] of Object.entries(files)) write(file, text);
  commit();
  return { cwd, write, commit };
}

function session(cwd) {
  const handlers = {};
  const bus = {};
  extension({
    registerTool: () => {},
    registerCommand: () => {},
    on: (name, fn) => (handlers[name] ??= []).push(fn),
    events: { on: (name, fn) => (bus[name] = fn), emit: () => {} },
    exec: (cmd, args) =>
      new Promise((resolve) => {
        execFile(cmd, args, { cwd }, (error, stdout, stderr) =>
          resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
        );
      }),
  });
  const ctx = { cwd };
  const fire = async (name, event) => {
    let last;
    for (const fn of handlers[name] ?? []) last = (await fn(event, ctx)) ?? last;
    return last;
  };
  return {
    bus,
    start: () => fire("before_agent_start", { messageType: "user" }),
    edited: (file, isError = false) =>
      fire("tool_result", { toolName: "edit", input: { path: file }, isError }),
    settle: (event = {}) =>
      fire("agent_before_settle", { outcome: "completed", entries: [], ...event }),
  };
}

const HELPER = "export function parseThing(x) {\n  return x;\n}\n";
const CALLER = 'import { parseThing } from "./a.mjs";\nparseThing(1);\n';
const A_TEST = 'import { parseThing } from "../src/a.mjs";\nparseThing(2);\n';
const OTHER_TEST = 'import test from "node:test";\ntest("other", () => {});\n';
const BASE = { "src/a.mjs": HELPER, "src/b.mjs": CALLER, "test/other.test.mjs": OTHER_TEST };

test("a clean edit settles without another turn", async (t) => {
  const { cwd, write } = repo(t, { ...BASE, "test/a.test.mjs": A_TEST });
  const s = session(cwd);
  await s.start();
  write("src/a.mjs", HELPER.replace("return x", "return x + 1"));
  await s.edited("src/a.mjs");
  assert.equal(await s.settle(), undefined);
});

test("an untested change to a shared function and a skipped test are raised once", async (t) => {
  const { cwd, write } = repo(t, BASE);
  const s = session(cwd);
  await s.start();
  write("src/a.mjs", HELPER.replace("return x", "return x + 1"));
  write("test/other.test.mjs", OTHER_TEST.replace("test(", "test.skip("));
  await s.edited(path.join(cwd, "src/a.mjs"));
  await s.edited("test/other.test.mjs");
  const earlier = { type: "custom_message", customType: "done-gate", content: "x" };
  const result = await s.settle({ entries: [earlier] });
  assert.equal(result.continue, true);
  assert.equal(result.entries[0], earlier, "an earlier handler's entry is kept");
  const { content, display } = result.entries[1];
  assert.equal(display, false);
  assert.match(
    content,
    /src\/a\.mjs `parseThing` is used by 1 other file\(s\) \(src\/b\.mjs\) and no test mentions it/,
  );
  assert.match(content, /test\/other\.test\.mjs:2 \.skip\(/);
  assert.equal(await s.settle(), undefined, "the continuation settles");
  await s.start();
  await s.edited("src/a.mjs");
  assert.equal(await s.settle(), undefined, "the same finding is not raised in a later run");
});

test("a test written but not yet added to git counts", async (t) => {
  const { cwd, write } = repo(t, BASE);
  const s = session(cwd);
  await s.start();
  write("src/a.mjs", HELPER.replace("return x", "return x + 1"));
  write("test/a.test.mjs", A_TEST);
  await s.edited("src/a.mjs");
  assert.equal(await s.settle(), undefined);
});

test("work committed during the run is still checked", async (t) => {
  const { cwd, write, commit } = repo(t, BASE);
  const s = session(cwd);
  await s.start();
  write("src/a.mjs", `${HELPER}// @ts-ignore\n`);
  await s.edited("src/a.mjs");
  commit();
  assert.match((await s.settle()).entries[0].content, /src\/a\.mjs:4 @ts-ignore/);
});

test("changes the agent did not make are not its findings", async (t) => {
  const { cwd, write } = repo(t, { ...BASE, "test/a.test.mjs": A_TEST });
  write("test/other.test.mjs", OTHER_TEST.replace("test(", "test.only("));
  const s = session(cwd);
  await s.start();
  assert.equal(await s.settle(), undefined, "nothing edited");
  write("src/a.mjs", HELPER.replace("return x", "return x + 1"));
  await s.edited("src/a.mjs");
  await s.edited("test/other.test.mjs", true);
  assert.equal(await s.settle(), undefined);
});

test("a repository without tests is not told its functions are untested", async (t) => {
  const { cwd, write } = repo(t, { "src/a.mjs": HELPER, "src/b.mjs": CALLER });
  const s = session(cwd);
  await s.start();
  write("src/a.mjs", HELPER.replace("return x", "return x + 1"));
  await s.edited("src/a.mjs");
  assert.equal(await s.settle(), undefined);
});

test("aborted runs, loops, children and PI_CHANGE_CHECK=off stay silent", async (t) => {
  const { cwd, write } = repo(t, BASE);
  const run = async (event) => {
    const s = session(cwd);
    await s.start();
    await s.edited("src/a.mjs");
    return s.settle(event);
  };
  write("src/a.mjs", `${HELPER}// @ts-ignore\n`);
  t.after(() => {
    setLoopActive("until", false);
    delete process.env.PI_CHANGE_CHECK;
    delete process.env.PI_SUBAGENT_CHILD;
  });
  assert.ok(await run(), "the control case speaks");
  assert.equal(await run({ outcome: "aborted" }), undefined);
  setLoopActive("until", true);
  assert.equal(await run(), undefined);
  setLoopActive("until", false);
  process.env.PI_CHANGE_CHECK = "off";
  assert.equal(await run(), undefined);
  delete process.env.PI_CHANGE_CHECK;
  process.env.PI_SUBAGENT_CHILD = "1";
  assert.equal(await run(), undefined);
});

test("only the debug markers done-gate listed are left to it", async (t) => {
  const { cwd, write } = repo(t, { ...BASE, "test/a.test.mjs": A_TEST });
  const s = session(cwd);
  await s.start();
  write("src/a.mjs", `${HELPER}log("[DEBUG-1]");\nlog("[DEBUG-2]");\n`);
  await s.edited("src/a.mjs");
  const entry = (content) => ({ type: "custom_message", customType: "done-gate", content });
  const listed = entry("Leftover debug instrumentation to remove: src/a.mjs:4.");
  const { content } = (await s.settle({ entries: [listed] })).entries[1];
  assert.doesNotMatch(content, /a\.mjs:4/);
  assert.match(content, /src\/a\.mjs:5 leftover debug marker/);
});
