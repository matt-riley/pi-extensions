// Approval is the user's to give: these pin which words give it, and to which PR.

import assert from "node:assert/strict";
import test from "node:test";

import { parseApproval, typedApproval } from "../approval.mjs";
import piWatchPrExtension from "../index.ts";

const URL_7 = "https://github.com/o/r/pull/7";
const URL_8 = "https://github.com/o/r/pull/8";

test("/pr-auto takes a PR and the approvals to add, or off", () => {
  const base = { target: null, fix: false, merge: false, off: false, show: false };
  assert.deepEqual(parseApproval(""), { ...base, show: true });
  assert.deepEqual(parseApproval("fix"), { ...base, fix: true });
  assert.deepEqual(parseApproval("#7 fix merge"), { ...base, target: "7", fix: true, merge: true });
  assert.deepEqual(parseApproval(`${URL_7} merge`), { ...base, target: URL_7, merge: true });
  assert.deepEqual(parseApproval("off"), { ...base, off: true });
  for (const args of ["yes", "fix off", "7 8 fix", "https://evil/x fix"])
    assert.match(parseApproval(args).error, /^Usage:/, args);
});

test("only a whole message that asks for it gives approval", () => {
  const merge = { target: null, fix: false, merge: true };
  for (const text of [
    "merge when CI is green please",
    "Merge it once the checks pass.",
    "ok, please merge the PR when it's green",
    "auto-merge when checks are green",
    "merge this when everything is green",
  ])
    assert.deepEqual(typedApproval(text), merge, text);
  assert.deepEqual(typedApproval("merge PR #7 when CI passes"), { ...merge, target: "7" });
  assert.deepEqual(typedApproval("Turn on Auto-fix"), { target: null, fix: true, merge: false });
  assert.deepEqual(typedApproval("enable autofix for #7"), {
    target: "7",
    fix: true,
    merge: false,
  });
  for (const text of [
    "merge",
    "merge it",
    "should we merge when CI is green?",
    "don't merge when CI is green",
    "merge when CI is green but ask me first",
    "merge when I say it is ready",
    "fix the tests and merge when CI is green",
    "how do I turn on auto-fix",
    "yes",
    "",
    undefined,
  ])
    assert.equal(typedApproval(text), null, String(text));
});

function host(snapshots = {}) {
  const h = { handlers: {}, notes: [], saved: [], sent: [], ghCalls: [] };
  piWatchPrExtension({
    registerTool: () => {},
    registerCommand: (name, command) => (h[name] = command.handler),
    on: (name, fn) => (h.handlers[name] = fn),
    appendEntry: (_type, data) => h.saved.push(data),
    sendMessage: (message) => h.sent.push(message),
    exec: async (_sh, args) => {
      h.ghCalls.push(args);
      const pr = args.includes("view") ? snapshots[args[args.indexOf("view") + 1]] : null;
      return pr ? { code: 0, stdout: JSON.stringify(pr) } : { code: 1, stdout: "" };
    },
  });
  h.ctx = {
    hasUI: true,
    isIdle: () => false,
    cwd: "/repo",
    ui: { notify: (text) => h.notes.push(text), setStatus: (_key, text) => (h.status = text) },
  };
  h.handlers.session_start({ reason: "startup" }, h.ctx);
  h.open = (url) =>
    h.handlers.tool_result({
      toolName: "bash",
      isError: false,
      input: { command: "gh pr create --fill" },
      content: [{ type: "text", text: url }],
    });
  h.type = (text, source = "interactive") => h.handlers.input({ text, source }, h.ctx);
  return h;
}

test("typed approval needs the user's own words and one PR it can mean", (t) => {
  const h = host();
  t.after(() => h.handlers.session_shutdown());
  const words = "merge when CI is green please";
  assert.equal(h.type(words), undefined, "no PR is watched, so the agent gets the message");
  h.open(URL_7);
  assert.match(h.notes.at(-1), /The agent asks before it pushes\. \/pr-auto fix/);
  for (const source of ["extension", "rpc", undefined])
    assert.equal(h.handlers.input({ text: words, source }, h.ctx), undefined);
  assert.equal(h.status, "watching PR #7");
  assert.deepEqual(h.type(words), { action: "handled" });
  assert.equal(h.status, "watching PR #7 (auto-merge)");
  assert.match(h.notes.at(-1), /PR #7: the agent may merge it when it is ready without asking/);
  h.open(URL_8);
  assert.equal(h.type("turn on auto-fix"), undefined, "two PRs: it could mean either");
  assert.deepEqual(h.type("turn on auto-fix for #8"), { action: "handled" });
  assert.equal(h.status, "watching PR #7 (auto-merge), #8 (auto-fix)");
});

test("a posting command is saved with the watch, even when it fails; a read is not", (t) => {
  const h = host();
  t.after(() => h.handlers.session_shutdown());
  h.open(URL_7);
  const run = (toolCallId, command, isError) => {
    const event = { toolName: "bash", toolCallId, input: { command } };
    h.handlers.tool_call(event, h.ctx);
    h.handlers.tool_result({ ...event, isError, content: [] }, h.ctx);
  };
  run("1", "gh pr view 7 --comments", false);
  assert.deepEqual(h.saved.at(-1).posts, []);
  run("2", "gh pr comment 7 -b done && false", true);
  assert.equal(h.saved.at(-1).posts.length, 1);
});

test("/pr-auto shows, adds and takes back approval, and can start watching a PR", async (t) => {
  const pr = { number: 9, url: "https://github.com/o/r/pull/9", state: "OPEN" };
  const h = host({ 9: pr, 10: { ...pr, number: 10, state: "MERGED" } });
  t.after(() => h.handlers.session_shutdown());
  await h["pr-auto"]("", h.ctx);
  assert.equal(h.notes.at(-1), "No PR is being watched.");
  h.open(URL_7);
  await h["pr-auto"]("9 fix", h.ctx);
  assert.equal(h.status, "watching PR #7, #9 (auto-fix)");
  await h["pr-auto"]("fix", h.ctx);
  assert.match(h.notes.at(-1), /^Which PR\? #7, #9 are watched/);
  await h["pr-auto"]("10 fix", h.ctx);
  assert.equal(h.notes.at(-1), "PR #10 is not open.");
  await h["pr-auto"]("9 merge", h.ctx);
  assert.equal(h.status, "watching PR #7, #9 (auto-fix, auto-merge)");
  await h["pr-auto"]("off", h.ctx);
  assert.equal(h.status, "watching PR #7, #9");
  assert.equal(h.saved.at(-1).merge, false);
});
