import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { disableGitSigning } from "../../../shared/test/no-git-signing.mjs";
const noul = (value) => ({ type: "noul", noul: value });
import quality from "../index.ts";

let repo;
before(() => {
  repo = mkdtempSync(join(tmpdir(), "quality-breakpoint-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  disableGitSigning();
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(repo, "a.mjs"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "init");
});
after(() => rmSync(repo, { recursive: true, force: true }));

function setup() {
  const handlers = new Map();
  const sent = [];
  const notes = [];
  const ledger = [];
  const pi = {
    registerCommand() {},
    registerTool() {},
    exec: async () => ({ code: 0, stdout: "" }),
    sendUserMessage() {},
    appendEntry: (customType, data) => ledger.push({ customType, data }),
    sendMessage: (message, options) => sent.push({ message, options }),
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  };
  quality(pi);
  const ctx = { cwd: repo, ui: { notify: (text, level) => notes.push({ text, level }) } };
  const emit = async (event, payload = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
  };
  return { emit, sent, notes, ledger };
}

const saved = process.env.PI_QUALITY_BREAKPOINT;
after(() => {
  if (saved === undefined) delete process.env.PI_QUALITY_BREAKPOINT;
  else process.env.PI_QUALITY_BREAKPOINT = saved;
});

test("quality extension: off by default, a code-changing run sends no suggestion and no Jev call", async () => {
  delete process.env.PI_QUALITY_BREAKPOINT;
  const h = setup();
  await h.emit("input", { text: "add b", source: "interactive" });
  writeFileSync(join(repo, "b.mjs"), "export const b = 2;\n");
  await h.emit("agent_end", {
    messages: [{ role: "assistant", content: "Added b.", stopReason: "stop" }],
  });
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.notes, []);
  assert.deepEqual(h.ledger, []);
});

test("quality extension: on, a changed tree with no TypeSafe key fails open without a suggestion", async () => {
  const env = process.env;
  process.env = {
    ...env,
    PI_QUALITY_BREAKPOINT: "1",
    TYPESAFE_API_KEY: "",
    LORE_TYPESAFE_API_KEY: "",
    LORE_CONFIG: join(repo, "absent.json"),
  };
  try {
    const h = setup();
    await h.emit("input", { text: "add c", source: "interactive" });
    writeFileSync(join(repo, "c.mjs"), "export const c = 3;\n");
    await h.emit("agent_end", {
      messages: [{ role: "assistant", content: "Added c.", stopReason: "stop" }],
    });
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.notes, []);
    // The attempt reached the shared helper, which recorded the failure.
    assert.equal(h.ledger.length, 1);
    assert.equal(h.ledger[0].customType, "jev-decision");
    assert.equal(h.ledger[0].data.feature, "quality-breakpoint");
    assert.notEqual(h.ledger[0].data.outcome, "ok");
  } finally {
    process.env = env;
  }
});

test("quality extension: on, an unchanged tree makes no Jev call", async () => {
  process.env.PI_QUALITY_BREAKPOINT = "1";
  const h = setup();
  await h.emit("input", { text: "explain c", source: "interactive" });
  await h.emit("agent_end", {
    messages: [{ role: "assistant", content: "c is 3.", stopReason: "stop" }],
  });
  assert.deepEqual(h.ledger, []);
  assert.deepEqual(h.sent, []);
});

test("quality extension: on, a breakpoint queues one nextTurn suggestion and never starts a turn", async () => {
  process.env.PI_QUALITY_BREAKPOINT = "1";
  const key = process.env.TYPESAFE_API_KEY;
  const realFetch = globalThis.fetch;
  process.env.TYPESAFE_API_KEY = "ts-test-key";
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const body = {
      model: "jev-1.16.0",
      answers: { mid_flight: noul(0.1), completed: noul(0.9), debugging: noul(0.1) },
      usage: { input_tokens: 200, output_tokens: 8 },
    };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const h = setup();
    await h.emit("input", { text: "add d", source: "interactive" });
    writeFileSync(join(repo, "d.mjs"), "export const d = 4;\n");
    const messages = [{ role: "assistant", content: "Added d.", stopReason: "stop" }];
    await h.emit("agent_end", { messages });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, "jev-1.16.0");
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.sent[0].options, { deliverAs: "nextTurn" });
    assert.equal(h.sent[0].message.customType, "quality-breakpoint");
    assert.match(h.sent[0].message.content, /Tidy-up suggestion/);
    assert.equal(h.notes.length, 2);
    assert.match(
      h.notes[0].text,
      /Jev reported jev-1\.16\.0; thresholds were tuned on jev-1\.13\.0/,
    );
    assert.equal(h.notes[0].level, "warning");
    assert.equal(h.ledger.length, 1);
    assert.equal(h.ledger[0].data.outcome, "ok");
    // Same user turn ending again (a retry) is not judged again.
    await h.emit("agent_end", { messages });
    assert.equal(requests.length, 1);
    assert.equal(h.sent.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    if (key === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = key;
  }
});
