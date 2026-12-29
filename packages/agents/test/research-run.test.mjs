import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import agents from "../index.ts";

function setupFakePi(t, { trusted = true, worktreeOps } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "agents-research-e2e-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".pi"), { recursive: true });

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
  };

  agents(pi, worktreeOps ? { research: worktreeOps } : undefined);

  const ctx = {
    cwd,
    isProjectTrusted: () => trusted,
    ui: { notify: (text, level) => notes.push({ text, level }) },
  };

  const emit = async (eventName, event = {}) => {
    for (const fn of handlers.get(eventName) ?? []) {
      await fn(event, ctx);
    }
  };

  return { cwd, commands, tools, handlers, notes, messages, ctx, emit };
}

function writeProjectFiles(
  cwd,
  {
    measureCmd = 'node -e "console.log(JSON.stringify({completed:1,cached:0,value:20}))"',
    verifyCmd = "true",
  } = {},
) {
  writeFileSync(
    path.join(cwd, ".pi", "principles.md"),
    "- **P1** [hard invariant]: Zero runtime dependencies.\n- P2: Keep modules focused.\n",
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
          goal: "Checks stay fast",
          priority: 1,
          measure: { command: measureCmd, direction: "lower", bar: 60, unit: "s" },
          verification: verifyCmd,
        },
      ],
    }),
  );
}

describe("/empirical-research end-to-end extension ownership", () => {
  it("creates a throwaway worktree, computes verdict in code via empirical_research_record, and removes worktree", async (t) => {
    const created = [];
    const removed = [];
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          const wt = path.join(cwd, ".fake-wt-1");
          mkdirSync(wt, { recursive: true });
          created.push(wt);
          return wt;
        },
        removeWorktree: async (_cwd, wt) => {
          removed.push(wt);
          rmSync(wt, { recursive: true, force: true });
        },
      },
    });
    writeProjectFiles(h.cwd);

    assert.ok(h.tools.has("empirical_research_record"), "registers empirical_research_record tool");

    await h.commands.get("empirical-research").handler("Can we simplify parser?", h.ctx);
    assert.equal(created.length, 1, "extension creates throwaway worktree");
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].text.includes("packages/agents/verdict.mjs"), false);
    assert.equal(h.messages[0].text.includes("G1 (P1,"), false);
    assert.match(h.messages[0].text, /priority 1/);
    assert.match(h.messages[0].text, /empirical_research_record/);
    assert.ok(h.messages[0].text.includes(created[0]), "prompt names the throwaway worktree");

    const toolRes = await h.tools.get("empirical_research_record").execute(
      "call-1",
      {
        principleChecks: [
          { id: "P1", status: "supports" },
          { id: "P2", status: "not-relevant" },
        ],
        goalChecks: [{ id: "G1", status: "supports" }],
        experiment: { ran: true, gatePassed: true },
        measurements: [
          { goalId: "G1", valid: true, baseline: [30, 31, 32], candidate: [20, 21, 22] },
        ],
      },
      undefined,
      undefined,
      h.ctx,
    );

    const text = toolRes.content[0].text;
    assert.match(text, /Verdict: proceed/);
    assert.deepEqual(removed, created, "throwaway worktree removed after verdict");
    assert.ok(h.notes.some((n) => /proceed/.test(n.text)));
  });

  it("forces dont-proceed in code when a hard invariant conflicts even if experiment passed", async (t) => {
    const removed = [];
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          const wt = path.join(cwd, ".fake-wt-2");
          mkdirSync(wt, { recursive: true });
          return wt;
        },
        removeWorktree: async (_cwd, wt) => {
          removed.push(wt);
        },
      },
    });
    writeProjectFiles(h.cwd);

    await h.commands.get("empirical-research").handler("Add lodash dependency?", h.ctx);
    const toolRes = await h.tools.get("empirical_research_record").execute(
      "call-2",
      {
        principleChecks: [
          { id: "P1", status: "conflicts", reason: "Adds runtime dependency" },
          { id: "P2", status: "supports" },
        ],
        goalChecks: [{ id: "G1", status: "supports" }],
        experiment: { ran: true, gatePassed: true },
        measurements: [],
      },
      undefined,
      undefined,
      h.ctx,
    );

    assert.match(toolRes.content[0].text, /Verdict: dont-proceed/);
    assert.equal(removed.length, 1);
  });

  it("cleans up the throwaway worktree and reports cant-tell when the turn ends without recorded results", async (t) => {
    const created = [];
    const removed = [];
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          const wt = path.join(cwd, ".fake-wt-3");
          mkdirSync(wt, { recursive: true });
          created.push(wt);
          return wt;
        },
        removeWorktree: async (_cwd, wt) => {
          removed.push(wt);
        },
      },
    });
    writeProjectFiles(h.cwd);

    await h.commands.get("empirical-research").handler("Test interruption", h.ctx);
    assert.equal(created.length, 1);

    await h.emit("agent_end", {});
    assert.deepEqual(removed, created, "worktree cleaned up on agent_end without results");
    assert.ok(h.notes.some((n) => /can't tell/i.test(n.text)));
  });

  it("cleans up the throwaway worktree on session_shutdown and /empirical-research stop", async (t) => {
    const removed = [];
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          const wt = path.join(cwd, `.fake-wt-${removed.length + 10}`);
          mkdirSync(wt, { recursive: true });
          return wt;
        },
        removeWorktree: async (_cwd, wt) => {
          removed.push(wt);
        },
      },
    });
    writeProjectFiles(h.cwd);

    await h.commands.get("empirical-research").handler("Shutdown test", h.ctx);
    await h.emit("session_shutdown", {});
    assert.equal(removed.length, 1, "worktree cleaned on session_shutdown");

    await h.commands.get("empirical-research").handler("Stop test", h.ctx);
    await h.commands.get("empirical-research").handler("stop", h.ctx);
    assert.equal(removed.length, 2, "worktree cleaned on /empirical-research stop");
  });

  it("runs goal measurements and verification gates in code when measureGoals is requested", async (t) => {
    const calls = [];
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          const wt = path.join(cwd, ".fake-wt-meas");
          mkdirSync(wt, { recursive: true });
          return wt;
        },
        removeWorktree: async () => {},
        runCommand: async (command, { cwd }) => {
          calls.push({ command, cwd });
          if (command === "npm run check") {
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          const isCandidate = cwd.includes(".fake-wt-meas");
          const val = isCandidate ? 15 : 30;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ completed: 1, cached: 0, value: val }) + "\n",
            stderr: "",
          };
        },
      },
    });
    writeProjectFiles(h.cwd, { measureCmd: "node bench/check.mjs", verifyCmd: "npm run check" });

    await h.commands.get("empirical-research").handler("Speed up check", h.ctx);
    const toolRes = await h.tools.get("empirical_research_record").execute(
      "call-meas",
      {
        principleChecks: [
          { id: "P1", status: "supports" },
          { id: "P2", status: "supports" },
        ],
        goalChecks: [{ id: "G1", status: "supports" }],
        experiment: { ran: true, measureGoals: ["G1"] },
      },
      undefined,
      undefined,
      h.ctx,
    );

    assert.match(toolRes.content[0].text, /Verdict: proceed/);
    assert.ok(
      calls.some((c) => c.command === "npm run check"),
      "extension ran verification gate",
    );
    assert.ok(
      calls.filter((c) => c.command === "node bench/check.mjs").length >= 4,
      "extension ran baseline and candidate samples",
    );
  });
});
