import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setLoopActive, setReadOnlyMode } from "../../../shared/mode-flags.mjs";
import extension from "../index.ts";

function harness(t, { cwd, branch = [] } = {}) {
  const dir = cwd ?? mkdtempSync(join(tmpdir(), "findings-ext-"));
  if (!cwd) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = {};
  const shared = {};
  const notes = [];
  const h = { cwd: dir, notes, entries: [...branch], status: undefined };
  let tool;
  let command;
  extension({
    on: (name, handler) => (handlers[name] = handler),
    registerTool: (def) => (tool = def),
    registerCommand: (_name, def) => (command = def),
    appendEntry: (customType, data) => h.entries.push({ type: "custom", customType, data }),
    events: { on: (name, handler) => (shared[name] = handler) },
  });
  const ctx = {
    cwd: dir,
    sessionManager: { getBranch: () => h.entries },
    ui: {
      notify: (message) => notes.push(message),
      setStatus: (_id, value) => (h.status = value),
    },
  };
  h.start = () => handlers.session_start({}, ctx);
  h.prompt = (prompt, messageType = "user") => {
    handlers.input({}, ctx);
    const sections = {};
    handlers.before_agent_start({ prompt, messageType, systemPromptOptions: { sections } }, ctx);
    return sections.findings;
  };
  h.record = (params) => tool.execute("id", params, undefined, undefined, ctx);
  h.fix = (id) => h.record({ update: [{ id, status: "fixed", note: "tests pass" }] });
  h.edit = (path = "a.js", isError = false) =>
    handlers.tool_result({ toolName: "edit", input: { path }, isError }, ctx);
  h.childEdit = (files) => shared["subagents:workspace_changed"]({ files });
  h.settle = (event = {}) => handlers.agent_before_settle(event, ctx);
  h.command = (args) => command.handler(args, ctx);
  h.start();
  return h;
}

test("reporting an audit's findings ends the run and shows what is open", async (t) => {
  const h = harness(t);
  assert.match(h.prompt("Audit this repo"), /save each finding/);
  h.edit("scratch.js");
  const result = await h.record({ add: ["one", "two"] });
  assert.match(result.content[0].text, /- \[ \] 1\. one\n- \[ \] 2\. two/);
  h.edit("report.md");
  assert.equal(h.settle(), undefined);
  assert.deepEqual(h.notes, ["2 of 2 audit findings open:\n1. one\n2. two"]);
  assert.equal(h.status, "findings: 2 open");
});

test("an agent working through the list is sent back until it stops making progress", async (t) => {
  const h = harness(t);
  h.prompt("Audit this repo");
  await h.record({ add: ["one", "two", "three"] });
  h.settle();

  assert.match(h.prompt("make the changes"), /still open in \.pi\/runs\/findings\.md/);
  await h.fix(1);
  const earlier = { customType: "done-gate" };
  const sent = h.settle({ entries: [earlier] });
  assert.equal(sent.continue, true);
  assert.equal(sent.entries[0], earlier);
  const { content, display } = sent.entries[1];
  assert.equal(display, false);
  assert.match(content, /^2 of 3 audit findings open:\n2\. two\n3\. three\n/);
  assert.match(content, /carry on with the ones the user asked for/);
  assert.match(content, /Stop only if the rest are outside that request or you need the user/);

  h.notes.length = 0;
  assert.equal(h.settle(), undefined, "no progress: it needs the user");
  assert.equal(h.notes.length, 1);
  await h.fix(2);
  assert.equal(h.settle().continue, true);
  await h.fix(3);
  assert.equal(h.settle(), undefined);
  assert.equal(h.notes.at(-1), "All 3 audit findings are closed.");
  assert.equal(h.status, undefined);
});

test("edits that close no finding are asked about once", async (t) => {
  const h = harness(t);
  await h.record({ add: ["one"] });
  h.prompt("make the changes");
  h.edit("a.js", true);
  assert.equal(h.settle(), undefined, "a failed edit changed nothing");
  h.childEdit(["a.js"]);
  assert.match(h.settle().entries[0].content, /Record any you have already dealt with/);
  h.edit();
  assert.equal(h.settle(), undefined);
  h.prompt("now something unrelated");
  h.edit();
  assert.equal(h.settle(), undefined);
});

test("a later session mentions an old list and only joins it when used", async (t) => {
  const first = harness(t);
  await first.record({ add: ["one", "two"] });

  const later = harness(t, { cwd: first.cwd });
  assert.match(later.notes[0], /^2 audit finding\(s\) still open from an earlier session/);
  assert.equal(later.prompt("add a feature"), undefined);
  later.edit();
  assert.equal(later.settle(), undefined);
  assert.match(later.prompt("what is left from the audit?"), /still open/);
  await later.fix(1);
  assert.equal(later.settle().continue, true);

  const restarted = harness(t, { cwd: first.cwd, branch: first.entries });
  assert.deepEqual(restarted.notes, []);
  assert.equal(restarted.status, "findings: 1 open");
  assert.match(restarted.prompt("is that everything done?"), /before you say what is left/);
});

test("plan mode, outer loops, failed runs and other messages are left alone", async (t) => {
  t.after(() => {
    setReadOnlyMode(false);
    setLoopActive("test", false);
  });
  const h = harness(t);
  await h.record({ add: ["one", "two"] });
  assert.equal(h.prompt("audit", "custom"), undefined);
  await h.fix(1);
  assert.equal(h.settle({ outcome: "error" }), undefined);
  setLoopActive("test", true);
  assert.equal(h.settle(), undefined);
  setLoopActive("test", false);
  setReadOnlyMode(true);
  assert.equal(h.settle(), undefined);
  assert.equal(h.prompt("audit"), undefined);
});

test("/findings shows the list, and clear sets it aside", async (t) => {
  const h = harness(t);
  await h.command("");
  assert.equal(h.notes.pop(), "No audit findings are saved here.");
  await h.record({ add: ["one"] });
  await h.command("");
  assert.equal(h.notes.pop(), "1 of 1 audit findings open:\n1. one");
  await h.command("clear");
  assert.match(h.notes.pop(), /^Set aside as \.pi\/runs\/findings-.*\.md\.$/);
  assert.equal(h.status, undefined);
  await h.command("clear");
  assert.equal(h.notes.pop(), "No audit findings are saved here.");
});

test("a subagent leaves the list to its parent", (t) => {
  process.env.PI_SUBAGENT_CHILD = "1";
  t.after(() => delete process.env.PI_SUBAGENT_CHILD);
  extension({
    on: () => assert.fail("registered a handler"),
    registerTool: () => assert.fail("registered a tool"),
  });
});
