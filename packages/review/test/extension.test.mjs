import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";

import {
  createToolRegistry,
  initialActiveToolNames,
  isActivatedOnRegistration,
  searchAndLoad,
} from "../../../shared/tool-search.mjs";
import extension from "../index.ts";

function loadReview(pi) {
  const tools = [];
  const commands = [];
  const hooks = pi ?? {
    registerTool: (def) => tools.push(def),
    registerCommand: (name, def) => commands.push({ name, ...def }),
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    on: () => {},
  };
  extension(hooks);
  return { tools, commands };
}

function loadTools() {
  return loadReview().tools;
}

test("rules command registers for duplicate checks", () => {
  const { commands } = loadReview();
  const rules = commands.find((command) => command.name === "rules");
  assert.ok(rules);
  assert.match(rules.description, /rules add/i);
});

test("preflight command registers for read-only pre-flight checks", () => {
  const { commands } = loadReview();
  const preflight = commands.find((command) => command.name === "preflight");
  assert.ok(preflight);
  assert.match(preflight.description, /\/preflight/);
});

const DEFERRED_REVIEW = ["lint_change", "verify_findings", "blast_radius", "change_health"];

const QUERIES = {
  lint_change: "lint_change staged diff preferences",
  verify_findings: "verify_findings review findings diff",
  blast_radius: "blast_radius callers diff definitions",
  change_health: "change_health pre-flight debug markers affected tests",
};

for (const name of DEFERRED_REVIEW) {
  test(`${name} stays out of the initial tool list`, () => {
    const tools = loadTools();
    const def = tools.find((tool) => tool.name === name);
    assert.ok(def, `${name} registered`);
    assert.equal(isActivatedOnRegistration(def), false, `${name} should be deferred`);
    const initial = initialActiveToolNames(tools);
    assert.equal(initial.includes(name), false);
  });

  test(`${name} is reachable through tool search`, () => {
    const tools = loadTools();
    const registry = createToolRegistry(tools);
    const matches = searchAndLoad(registry, QUERIES[name], 8);
    assert.ok(
      matches.some((match) => match.name === name),
      `search did not load ${name}: ${JSON.stringify(matches)}`,
    );
    assert.ok(registry.getActiveTools().includes(name));
  });
}

test("/rules scaffold routes to the scaffolder", async () => {
  const { commands } = loadReview();
  const rules = commands.find((command) => command.name === "rules");
  const cwd = mkdtempSync(join(tmpdir(), "pi-review-ext-"));
  try {
    const notes = [];
    await rules.handler("scaffold typescript no-x", {
      cwd,
      ui: { notify: (message, level) => notes.push({ message, level }) },
    });
    assert.equal(notes[0].level, "info");
    assert.ok(existsSync(join(cwd, ".pi", "lint-rules", "no-x", "plugin.mjs")));
    await rules.handler("scaffold", { cwd, ui: { notify: (m, l) => notes.push({ m, l }) } });
    assert.equal(notes[1].l, "warning");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("present_response automatically launches the saved answer only in a TUI", async (t) => {
  const entries = [];
  const launches = [];
  const notices = [];
  const tools = new Map();
  let serve;
  const stub = t.mock.method(http, "createServer", (callback) => {
    serve = callback;
    return {
      once() {},
      listen(_port, _host, ready) {
        ready();
      },
      address: () => ({ port: 4567 }),
      close() {},
      closeAllConnections() {},
    };
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  extension({
    on() {},
    registerCommand() {},
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    appendEntry(customType, data) {
      entries.push({ id: String(entries.length), type: "custom", customType, data });
    },
    async exec(bin, args) {
      assert.equal(entries.at(-1).customType, "interactive-response");
      launches.push({ bin, args });
      return { code: 0 };
    },
  });
  const data = {
    title: "How recovery works",
    blocks: [{ kind: "text", heading: "Lease", items: ["Read the checkpoint."] }],
  };
  const run = (mode, params = data) =>
    tools.get("present_response").execute("call", params, undefined, undefined, {
      mode,
      hasUI: mode !== "print",
      sessionManager: { getBranch: () => entries },
      ui: { notify: (msg) => notices.push(msg) },
    });
  await run("rpc");
  await run("print");
  const invalid = await run("tui", {
    ...data,
    blocks: [{ kind: "table", columns: ["a", "b"], rows: [["short"]] }],
  });
  assert.equal(invalid.isError, true);
  assert.equal(launches.length, 0);
  const result = await run("tui");
  assert.doesNotMatch(result.content[0].text, /Open \/view response/);
  assert.equal(launches.length, 1);
  const { bin, args } = launches[0];
  assert.equal(bin, "terminal-browser");
  const url = new URL(args[1]);
  let page;
  await serve(
    { method: "GET", url: url.pathname, headers: { host: url.host } },
    {
      setHeader() {},
      writeHead() {
        return this;
      },
      end(html) {
        page = html;
      },
    },
  );
  assert.match(page, /<title>How recovery works<\/title>/);
  assert.deepEqual(notices, []);
});

test("present_response in the TUI warns with a clickable link to the saved answer when the pane cannot open", async (t) => {
  const entries = [];
  const notices = [];
  const tools = new Map();
  let closed = 0;
  const stub = t.mock.method(http, "createServer", () => ({
    once() {},
    listen(_port, _host, ready) {
      ready();
    },
    address: () => ({ port: 4567 }),
    close() {
      closed += 1;
    },
    closeAllConnections() {},
  }));
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  extension({
    on() {},
    registerCommand() {},
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    appendEntry(customType, data) {
      entries.push({ id: String(entries.length), type: "custom", customType, data });
    },
    async exec() {
      throw Object.assign(new Error("spawn terminal-browser ENOENT"), { code: "ENOENT" });
    },
  });
  const result = await tools.get("present_response").execute(
    "call",
    {
      title: "How recovery works",
      blocks: [{ kind: "text", heading: "Lease", items: ["Read it."] }],
    },
    undefined,
    undefined,
    {
      mode: "tui",
      hasUI: true,
      sessionManager: { getBranch: () => entries },
      ui: { notify: (msg, level) => notices.push({ msg, level }) },
    },
  );
  assert.equal(result.isError, undefined);
  assert.equal(entries.at(-1).customType, "interactive-response");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warning");
  const esc = String.fromCharCode(27);
  assert.match(
    notices[0].msg,
    new RegExp(
      `^Response saved\\. Could not open the pane: spawn terminal-browser ENOENT\\. Retry with /view response\\.\\nOpen ${esc}\\]8;;(http://127\\.0\\.0\\.1:4567/[0-9a-f-]{36})${esc}\\\\\\1${esc}\\]8;;${esc}\\\\$`,
    ),
  );
  assert.equal(closed, 0);
});
