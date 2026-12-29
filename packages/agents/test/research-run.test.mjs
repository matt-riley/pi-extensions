import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import agents from "../index.ts";

function setupFakePi(t, { trusted = true, worktreeOps, sendUserMessage } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "agents-research-e2e-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".pi"), { recursive: true });

  const commands = new Map();
  const tools = new Map();
  const handlers = new Map();
  const notes = [];
  const messages = [];
  let activeTools = ["read", "bash"];

  const pi = {
    registerCommand: (name, def) => commands.set(name, def),
    registerTool: (def) => tools.set(def.name, def),
    getActiveTools: () => [...activeTools],
    setActiveTools: (next) => {
      activeTools = [...next];
    },
    on: (event, fn) => {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    sendUserMessage: sendUserMessage ?? ((text, options) => messages.push({ text, options })),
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

  return {
    cwd,
    commands,
    tools,
    handlers,
    notes,
    messages,
    ctx,
    emit,
    getActiveTools: () => [...activeTools],
  };
}

function writeProjectFiles(
  cwd,
  { measureCmd = "node bench/check.mjs", verifyCmd = "npm run check" } = {},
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
  it("disallows model-supplied gatePassed/measurements, activates/restores tool, measures in code, and removes worktree", async (t) => {
    const created = [];
    const removed = [];
    const calls = [];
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
        runCommand: async (command, { cwd }) => {
          calls.push({ command, cwd });
          if (command === "npm run check") {
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          const val = cwd.includes(".fake-wt-1") ? 15 : 30;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ completed: 1, cached: 0, value: val }) + "\n",
            stderr: "",
          };
        },
      },
    });
    writeProjectFiles(h.cwd);

    const recordTool = h.tools.get("empirical_research_record");
    assert.ok(recordTool);
    assert.equal("measurements" in recordTool.parameters.properties, false);
    assert.equal("gatePassed" in recordTool.parameters.properties.experiment.properties, false);

    assert.deepEqual(h.getActiveTools(), ["read", "bash"]);
    await h.commands.get("empirical-research").handler("Can we simplify parser?", h.ctx);
    assert.ok(h.getActiveTools().includes("empirical_research_record"), "activates deferred tool");
    assert.equal(created.length, 1);

    const toolRes = await recordTool.execute(
      "call-1",
      {
        principleChecks: [
          { id: "P1", status: "supports" },
          { id: "P2", status: "not-relevant" },
        ],
        goalChecks: [{ id: "G1", status: "supports" }],
        experiment: { ran: true },
      },
      undefined,
      undefined,
      h.ctx,
    );

    assert.match(toolRes.content[0].text, /Verdict: proceed/);
    assert.deepEqual(removed, created);
    assert.deepEqual(h.getActiveTools(), ["read", "bash"], "restores previous active tools");
    assert.ok(calls.some((c) => c.command === "npm run check"));
    assert.ok(calls.filter((c) => c.command === "node bench/check.mjs").length >= 6);
  });

  it("fails closed to cant-tell when no throwaway worktree exists instead of comparing cwd with itself", async (t) => {
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async () => null,
        removeWorktree: async () => {},
      },
    });
    writeProjectFiles(h.cwd);

    await h.commands.get("empirical-research").handler("Compare without git", h.ctx);
    const res = await h.tools.get("empirical_research_record").execute(
      "call-nowt",
      {
        principleChecks: [
          { id: "P1", status: "supports" },
          { id: "P2", status: "supports" },
        ],
        goalChecks: [{ id: "G1", status: "supports" }],
        experiment: { ran: true },
      },
      undefined,
      undefined,
      h.ctx,
    );
    assert.match(res.content[0].text, /Verdict: cant-tell/);
    assert.match(res.content[0].text, /No throwaway worktree/i);
  });

  it("ignores agent_before_settle before research task starts, then cleans up if settled without results", async (t) => {
    const created = [];
    const removed = [];
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          const wt = path.join(cwd, ".fake-wt-settle");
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

    await h.commands.get("empirical-research").handler("Queued follow-up", h.ctx);
    // Earlier turn settling before before_agent_start must not kill the queued run.
    await h.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(removed.length, 0);

    // Once the research task starts and settles without calling record, clean up & cant-tell.
    await h.emit("before_agent_start", {});
    await h.emit("agent_before_settle", { outcome: "completed" });
    assert.deepEqual(removed, created);
    assert.deepEqual(h.getActiveTools(), ["read", "bash"]);
    assert.ok(h.notes.some((n) => /can't tell/i.test(n.text)));
  });

  it("uses real revision snapshot for run-scoped jobs and does not poison on unfinished terminal_read", async (t) => {
    const rev = { head: "abc1234", fingerprint: "fp1" };
    const gateCalls = [];
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          const wt = path.join(cwd, ".fake-wt-job");
          mkdirSync(wt, { recursive: true });
          return wt;
        },
        removeWorktree: async () => {},
        snapshot: async () => rev,
        runCommand: async (command, { cwd }) => {
          if (command === "npm run check") {
            gateCalls.push(command);
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          const val = cwd.includes(".fake-wt-job") ? 15 : 30;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ completed: 1, cached: 0, value: val }) + "\n",
            stderr: "",
          };
        },
      },
    });
    writeProjectFiles(h.cwd);

    await h.commands.get("empirical-research").handler("Job test", h.ctx);
    await h.emit("tool_result", {
      toolName: "terminal_start",
      details: { job: { version: 1, id: "j1" } },
    });
    // Reading while still running must not poison the run.
    await h.emit("tool_result", {
      toolName: "terminal_read",
      input: { id: "j1" },
      details: { job: { version: 1, id: "j1", status: "running" } },
    });
    // Completed untouched job matching real snapshot satisfies the gate.
    await h.emit("tool_result", {
      toolName: "terminal_read",
      input: { id: "j1" },
      details: {
        job: {
          version: 1,
          id: "j1",
          command: "npm run check",
          cwd: h.cwd,
          status: "exited",
          exit_code: 0,
          signal: null,
          cleanup_error: null,
          interacted: false,
          owner: "agent",
          before: rev,
          after: rev,
          output: "ok",
        },
      },
    });

    const res = await h.tools.get("empirical_research_record").execute(
      "call-job",
      {
        principleChecks: [
          { id: "P1", status: "supports" },
          { id: "P2", status: "supports" },
        ],
        goalChecks: [{ id: "G1", status: "supports" }],
        experiment: { ran: true },
      },
      undefined,
      undefined,
      h.ctx,
    );
    assert.match(res.content[0].text, /Verdict: proceed/);
    assert.equal(gateCalls.length, 0, "accepted untouched job satisfied gate without re-running");
  });

  it("cleans up worktree and restores tools when sendUserMessage throws", async (t) => {
    const removed = [];
    const h = setupFakePi(t, {
      sendUserMessage: () => {
        throw new Error("dispatch exploded");
      },
      worktreeOps: {
        createWorktree: async (cwd) => {
          const wt = path.join(cwd, ".fake-wt-throw");
          mkdirSync(wt, { recursive: true });
          return wt;
        },
        removeWorktree: async (_cwd, wt) => {
          removed.push(wt);
        },
      },
    });
    writeProjectFiles(h.cwd);

    await h.commands.get("empirical-research").handler("Will throw", h.ctx);
    assert.equal(removed.length, 1);
    assert.deepEqual(h.getActiveTools(), ["read", "bash"]);
    assert.ok(h.notes.some((n) => /dispatch exploded/.test(n.text)));
  });

  it("does not compute verdict or clear a newer run if interrupted mid-measurement", async (t) => {
    let releaseMeasure;
    const measurePaused = new Promise((r) => {
      releaseMeasure = r;
    });
    let wtCount = 0;
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          wtCount += 1;
          const wt = path.join(cwd, `.fake-wt-race-${wtCount}`);
          mkdirSync(wt, { recursive: true });
          return wt;
        },
        removeWorktree: async () => {},
        runCommand: async () => {
          await measurePaused;
          return { exitCode: 0, stdout: '{"completed":1,"cached":0,"value":10}\n', stderr: "" };
        },
      },
    });
    writeProjectFiles(h.cwd);

    await h.commands.get("empirical-research").handler("Run 1", h.ctx);
    const pendingRecord = h.tools.get("empirical_research_record").execute(
      "call-race",
      {
        principleChecks: [
          { id: "P1", status: "supports" },
          { id: "P2", status: "supports" },
        ],
        goalChecks: [{ id: "G1", status: "supports" }],
        experiment: { ran: true },
      },
      undefined,
      undefined,
      h.ctx,
    );

    // Interrupt Run 1 and immediately start Run 2 while Run 1's measurement is still awaiting.
    await h.commands.get("empirical-research").handler("stop", h.ctx);
    await h.commands.get("empirical-research").handler("Run 2", h.ctx);
    releaseMeasure();
    const raceRes = await pendingRecord;
    assert.equal(raceRes.isError, true);
    assert.match(raceRes.content[0].text, /interrupted/i);

    // Run 2 must still be active (not cleared by Run 1).
    await h.commands.get("empirical-research").handler("Run 3", h.ctx);
    assert.ok(h.notes.some((n) => /already active/i.test(n.text)));
  });
});
