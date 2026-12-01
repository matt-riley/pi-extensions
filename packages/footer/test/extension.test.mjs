import assert from "node:assert/strict";
import { test } from "node:test";
import { installFooter } from "../extension.mjs";
import { tui } from "./tui-fixture.mjs";

test("footer refreshes real activity through settlement and keeps detail out of the default view", async () => {
  const handlers = {},
    commands = {},
    notices = [];
  let render,
    refreshes = 0,
    idle = true;
  const statuses = new Map();
  const pi = {
    on: (event, fn) => {
      handlers[event] = fn;
    },
    registerCommand: (name, def) => {
      commands[name] = def;
    },
  };
  const ctx = {
    cwd: "/repo",
    model: { provider: "test", id: "model" },
    thinkingLevel: "high",
    isIdle: () => idle,
    getContextUsage: () => ({ percent: 25 }),
    sessionManager: {
      getBranch: () => [
        {
          type: "message",
          message: { role: "assistant", usage: { input: 100, output: 50, cost: { total: 0.02 } } },
        },
      ],
    },
    ui: {
      notify: (text) => notices.push(text),
      setFooter: (factory) => {
        render = factory?.(
          {
            requestRender: () => {
              refreshes++;
            },
          },
          { fg: (_c, text) => text },
          { getGitBranch: () => "main", getExtensionStatuses: () => statuses },
        ).render;
      },
    },
  };
  installFooter(pi, tui);
  handlers.session_start({}, ctx);
  assert.match(render(100)[0], /repo · main/);
  assert.match(render(100)[0], /ready/);
  assert.doesNotMatch(render(100)[0], /\$/);
  idle = false;
  handlers.agent_start({}, ctx);
  assert.match(render(100)[0], /working/);
  // A low-level run ending is not final settlement.
  handlers.agent_end({}, ctx);
  assert.match(render(100)[0], /working/);
  idle = true;
  handlers.agent_settled({}, ctx);
  assert.match(render(100)[0], /ready/);
  statuses.set("plan-mode", "plan (read-only)");
  assert.match(render(100)[0], /planning/);
  await commands.footer.handler("details", ctx);
  assert.match(notices[0], /100/);
  assert.match(notices[0], /50/);
  assert.match(notices[0], /0.020/);
  assert.match(notices[0], /plan \(read-only\)/);
  assert.ok(refreshes >= 3);
  await commands.footer.handler("", ctx);
  assert.equal(render, undefined);
  await commands.footer.handler("", ctx);
  assert.equal(typeof render, "function");
});

test("the footer lays out its line with the pi-tui helpers it is given", () => {
  let render;
  const handlers = {};
  const pi = { on: (event, fn) => (handlers[event] = fn), registerCommand() {} };
  const ctx = {
    cwd: "/クリーンアップ",
    model: { id: "モデル" },
    ui: {
      setFooter: (factory) => {
        render = factory({}, { fg: (_c, text) => text }, { getGitBranch: () => "main" }).render;
      },
    },
  };
  installFooter(pi, tui);
  handlers.session_start({}, ctx);
  for (const width of [4, 10, 20, 30]) {
    const [line] = render(width);
    assert.ok(tui.visibleWidth(line) <= width, `${width}: ${line}`);
  }
});

test("/footer warns on unknown arguments instead of toggling the footer off", async () => {
  const handlers = {},
    commands = {},
    notices = [];
  let render;
  const pi = {
    on: (event, fn) => {
      handlers[event] = fn;
    },
    registerCommand: (name, def) => {
      commands[name] = def;
    },
  };
  const ctx = {
    cwd: "/repo",
    ui: {
      notify: (text, level) => notices.push({ text, level }),
      setFooter: (factory) => {
        render = factory?.({}, { fg: (_c, text) => text }, { getGitBranch: () => "main" }).render;
      },
    },
  };
  installFooter(pi, tui);
  handlers.session_start({}, ctx);
  assert.equal(typeof render, "function");

  await commands.footer.handler("detials", ctx);
  assert.equal(typeof render, "function", "typo must not toggle footer off");
  assert.deepEqual(notices, [{ text: "Usage: /footer [details]", level: "warning" }]);

  await commands.footer.handler("  ", ctx);
  assert.equal(render, undefined, "blank args still toggle footer off");
});

test("footer surfaces active transient extension statuses and large-context 300k cap", async () => {
  const handlers = {},
    commands = {},
    notices = [];
  let render;
  const statuses = new Map([
    ["router", "router: armed"],
    ["until", "until 2/5"],
    ["prompt-coach", "prompt-coach: improving"],
  ]);
  const painted = [];
  const pi = {
    on: (event, fn) => {
      handlers[event] = fn;
    },
    registerCommand: (name, def) => {
      commands[name] = def;
    },
  };
  const ctx = {
    cwd: "/repo",
    model: { provider: "anthropic", id: "claude-sonnet-4" },
    thinkingLevel: "high",
    isIdle: () => false,
    getContextUsage: () => ({ tokens: 240_000, contextWindow: 1_000_000, percent: 24 }),
    sessionManager: { getBranch: () => [] },
    ui: {
      notify: (text) => notices.push(text),
      setFooter: (factory) => {
        render = factory?.(
          { requestRender() {} },
          {
            fg: (color, text) => {
              painted.push({ color, text });
              return text;
            },
          },
          { getGitBranch: () => "main", getExtensionStatuses: () => statuses },
        ).render;
      },
    },
  };
  installFooter(pi, tui);
  handlers.session_start({}, ctx);
  const [line] = render(140);
  assert.match(line, /until 2\/5/);
  assert.match(line, /prompt-coach: improving/);
  assert.doesNotMatch(line, /router: armed/);
  assert.match(line, /24% \(80% cap\)/);
  assert.ok(
    painted.some((entry) => entry.text.includes("24% (80% cap)") && entry.color === "warning"),
    "large-context cap color should escalate using the capped percentage",
  );
  // /footer details still shows all statuses including router.
  await commands.footer.handler("details", ctx);
  assert.match(notices[0], /router: armed/);
});
