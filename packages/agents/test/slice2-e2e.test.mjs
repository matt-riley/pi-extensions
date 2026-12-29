import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import agents from "../index.ts";

function setupFakePi(t, { trusted = true, trailLoaded = false } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "agents-slice2-e2e-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".pi", "runs"), { recursive: true });

  const commands = new Map();
  const tools = new Map();
  const handlers = new Map();
  const notes = [];
  const messages = [];

  const pi = {
    registerCommand: (name, def) => commands.set(name, def),
    registerTool: (def) => tools.set(def.name, def),
    on: (event, fn) => {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    sendUserMessage: (text, options) => messages.push({ text, options }),
    getActiveTools: () => (trailLoaded ? ["decision_log"] : []),
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  };

  agents(pi, {
    research: {
      createWorktree: async () => null,
      removeWorktree: async () => {},
    },
  });

  const ctx = {
    cwd,
    isProjectTrusted: () => trusted,
    sessionManager: { getSessionId: () => "sess-slice2" },
    ui: { notify: (text, level) => notes.push({ text, level }) },
  };

  const emit = async (eventName, event = {}) => {
    for (const fn of handlers.get(eventName) ?? []) {
      await fn(event, ctx);
    }
  };

  return { cwd, commands, tools, handlers, notes, messages, ctx, emit };
}

function writeProjectFiles(cwd) {
  writeFileSync(
    path.join(cwd, ".pi", "principles.md"),
    [
      "- **P1** [hard invariant]: Never use `console.log` in production modules.",
      "- P2: Prefer explicit error messages over silent fallbacks.",
      "- P3: Run tests before committing any change.",
    ].join("\n"),
  );
  writeFileSync(
    path.join(cwd, ".pi", "goals.json"),
    JSON.stringify({
      $schema: "https://pi-extensions.mattriley.tools/schemas/goals.schema.json",
      version: 1,
      goals: [
        {
          id: "G1",
          subsystem: "check",
          goal: "npm run check stays fast",
          priority: 1,
          measure: { command: "node bench/check.mjs", direction: "lower", bar: 60, unit: "s" },
          verification: "npm run check",
        },
        {
          id: "G2",
          subsystem: "startup",
          goal: "Fast extension load",
          priority: 2,
          measure: { command: "node bench/load.mjs", direction: "lower", bar: 100, unit: "ms" },
          verification: "npm run check",
        },
      ],
    }),
  );
}

describe("Slice 2 end-to-end through registered commands, tool, and hooks", () => {
  it("/design-principles draft and /project-goals draft mine sources into .pi/runs/ proposals and never edit project files", async (t) => {
    const u = setupFakePi(t, { trusted: false });
    await u.commands.get("design-principles").handler("draft", u.ctx);
    await u.commands.get("project-goals").handler("draft", u.ctx);
    assert.equal(u.messages.length, 0);
    assert.equal(u.notes.length, 2);
    assert.equal(u.notes[0].level, "error");
    assert.equal(u.notes[1].level, "error");

    const h = setupFakePi(t, { trusted: true });
    writeFileSync(path.join(h.cwd, "AGENTS.md"), "# Rules\n");
    writeFileSync(
      path.join(h.cwd, ".pi", "runs", "decisions.tsv"),
      "ts\tphase\tdecision\twhy\tevidence\tresult\n",
    );

    await h.commands.get("design-principles").handler("draft", h.ctx);
    await h.commands.get("project-goals").handler("draft", h.ctx);
    assert.equal(h.messages.length, 2);
    assert.ok(h.messages[0].text.includes(".pi/runs/principles-draft.md"));
    assert.ok(h.messages[0].text.includes("Do not create or edit .pi/principles.md."));
    assert.ok(h.messages[0].text.includes("AGENTS.md"));
    assert.ok(h.messages[1].text.includes(".pi/runs/goals-draft.json"));
    assert.ok(h.messages[1].text.includes("Do not create or edit .pi/goals.json."));
    assert.equal(existsSync(path.join(h.cwd, ".pi", "principles.md")), false);
    assert.equal(existsSync(path.join(h.cwd, ".pi", "goals.json")), false);
  });

  it("tool_call hook injects relevant principle/goal Context into subagent briefs only during active /empirical-research", async (t) => {
    const h = setupFakePi(t, { trusted: true });
    writeProjectFiles(h.cwd);

    // Outside /empirical-research: children get nothing.
    const outsideEvent = {
      toolName: "subagent",
      input: { agent: "scout", task: "Inspect check performance for G1 and P1" },
    };
    await h.emit("tool_call", outsideEvent);
    assert.equal(outsideEvent.input.task, "Inspect check performance for G1 and P1");

    // During /empirical-research: relevant ids and text are placed in Context.
    await h.commands.get("empirical-research").handler("Speed up check subsystem", h.ctx);
    const activeEvent = {
      toolName: "subagent",
      input: { agent: "scout", task: "Inspect G1 and P1 in check" },
    };
    await h.emit("tool_call", activeEvent);
    assert.ok(activeEvent.input.task.includes("## Context"));
    assert.ok(activeEvent.input.task.includes("P1 [hard invariant]"));
    assert.ok(activeEvent.input.task.includes("G1 (priority 1, check)"));
    assert.equal(activeEvent.input.task.includes("G2"), false);
  });

  it("empirical_research_record appends verdict and checked evidence to trail decisions.tsv only when trail is loaded", async (t) => {
    const off = setupFakePi(t, { trusted: true, trailLoaded: false });
    writeProjectFiles(off.cwd);
    await off.commands.get("empirical-research").handler("Test without trail", off.ctx);
    await off.tools.get("empirical_research_record").execute(
      "c1",
      {
        principleChecks: [
          { id: "P1", status: "supports" },
          { id: "P2", status: "not-relevant" },
          { id: "P3", status: "supports" },
        ],
        goalChecks: [
          { id: "G1", status: "supports" },
          { id: "G2", status: "not-relevant" },
        ],
        experiment: { ran: true, gatePassed: true, evidence: ".pi/goals.json:1" },
      },
      undefined,
      undefined,
      off.ctx,
    );
    assert.equal(existsSync(path.join(off.cwd, ".pi", "runs", "decisions.tsv")), false);

    const on = setupFakePi(t, { trusted: true, trailLoaded: true });
    writeProjectFiles(on.cwd);
    await on.commands.get("empirical-research").handler("Test with trail", on.ctx);
    const res = await on.tools.get("empirical_research_record").execute(
      "c2",
      {
        principleChecks: [
          { id: "P1", status: "supports" },
          { id: "P2", status: "not-relevant" },
          { id: "P3", status: "supports" },
        ],
        goalChecks: [
          { id: "G1", status: "supports" },
          { id: "G2", status: "not-relevant" },
        ],
        experiment: { ran: true, gatePassed: true, evidence: ".pi/goals.json:1" },
      },
      undefined,
      undefined,
      on.ctx,
    );
    assert.ok(res.content[0].text.includes("Verdict: proceed"));
    assert.ok(res.content[0].text.includes("Trail:"));
    const tsv = readFileSync(path.join(on.cwd, ".pi", "runs", "decisions.tsv"), "utf8");
    assert.ok(tsv.includes("empirical-research"));
    assert.ok(tsv.includes("proceed: Test with trail"));
    assert.ok(tsv.includes(".pi/goals.json:1"));
  });

  it("/prose-audit principles flags enforceable principles in .pi/principles.md without editing it", async (t) => {
    const u = setupFakePi(t, { trusted: false });
    writeProjectFiles(u.cwd);
    await u.commands.get("prose-audit").handler("principles", u.ctx);
    assert.equal(u.notes[0].level, "error");
    assert.match(u.notes[0].text, /not trusted/i);

    const h = setupFakePi(t, { trusted: true });
    writeProjectFiles(h.cwd);
    const before = readFileSync(path.join(h.cwd, ".pi", "principles.md"), "utf8");
    await h.commands.get("prose-audit").handler("principles", h.ctx);
    assert.equal(h.messages.length, 0);
    assert.equal(h.notes[0].level, "warning");
    assert.ok(h.notes[0].text.includes("Enforceable"));
    assert.equal(readFileSync(path.join(h.cwd, ".pi", "principles.md"), "utf8"), before);
  });
});
