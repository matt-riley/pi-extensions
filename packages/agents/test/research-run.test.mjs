import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
          const wtPath = typeof wt === "string" ? wt : wt.path;
          removed.push(wtPath);
          rmSync(wtPath, { recursive: true, force: true });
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

    // Once the research task starts, agent_before_settle with completed must NOT end the run
    // (other extensions may continue the turn there); agent_settled cleans up & cant-tell.
    await h.emit("before_agent_start", {});
    await h.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(removed.length, 0, "completed agent_before_settle must not end run prematurely");
    assert.ok(h.getActiveTools().includes("empirical_research_record"));

    await h.emit("agent_settled", { outcome: "completed" });
    assert.equal(removed.length, 1);
    assert.deepEqual(h.getActiveTools(), ["read", "bash"]);
    assert.ok(h.notes.some((n) => /can't tell/i.test(n.text)));
  });

  it("uses real revision snapshot for run-scoped jobs and does not poison on unfinished terminal_read", async (t) => {
    const rev = { head: "abc1234", fingerprint: "fp1" };
    const gateCalls = [];
    let createdWt = "";
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          createdWt = path.join(cwd, ".fake-wt-job");
          mkdirSync(createdWt, { recursive: true });
          return createdWt;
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
          cwd: createdWt,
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
  it("interrupts on agent_before_settle when outcome is not completed", async (t) => {
    const removed = [];
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          const wt = path.join(cwd, ".fake-wt-abort");
          mkdirSync(wt, { recursive: true });
          return wt;
        },
        removeWorktree: async (_cwd, wt) => {
          removed.push(wt);
        },
      },
    });
    writeProjectFiles(h.cwd);

    await h.commands.get("empirical-research").handler("Will abort", h.ctx);
    await h.emit("before_agent_start", {});
    await h.emit("agent_before_settle", { outcome: "aborted" });
    assert.equal(removed.length, 1);
    assert.deepEqual(h.getActiveTools(), ["read", "bash"]);
    assert.ok(h.notes.some((n) => /interrupted \(aborted\)/i.test(n.text)));
  });

  it("rejects job evidence from main cwd and rechecks worktree revision before skipping gate", async (t) => {
    let currentWtRev = { head: "abc1234", fingerprint: "wt-fp1" };
    const mainRev = { head: "abc1234", fingerprint: "main-fp1" };
    const gateCalls = [];
    let createdWt = "";
    const h = setupFakePi(t, {
      worktreeOps: {
        createWorktree: async (cwd) => {
          createdWt = path.join(cwd, ".fake-wt-revcheck");
          mkdirSync(createdWt, { recursive: true });
          return createdWt;
        },
        removeWorktree: async () => {},
        snapshot: async (dir) =>
          path.resolve(dir) === path.resolve(createdWt) ? currentWtRev : mainRev,
        runCommand: async (command, { cwd }) => {
          if (command === "npm run check") {
            gateCalls.push(cwd);
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          const val = cwd.includes(".fake-wt-revcheck") ? 15 : 30;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ completed: 1, cached: 0, value: val }) + "\n",
            stderr: "",
          };
        },
      },
    });
    writeProjectFiles(h.cwd);

    await h.commands.get("empirical-research").handler("Rev check", h.ctx);
    // Job that ran in main cwd must NOT be accepted for candidate gate.
    await h.emit("tool_result", {
      toolName: "terminal_start",
      details: { job: { version: 1, id: "j-main" } },
    });
    await h.emit("tool_result", {
      toolName: "terminal_read",
      input: { id: "j-main" },
      details: {
        job: {
          version: 1,
          id: "j-main",
          command: "npm run check",
          cwd: h.cwd,
          status: "exited",
          exit_code: 0,
          signal: null,
          cleanup_error: null,
          interacted: false,
          owner: "agent",
          before: mainRev,
          after: mainRev,
          output: "ok",
        },
      },
    });

    // Job that ran in worktree at wt-fp1 is initially accepted, then becomes stale when worktree changes to wt-fp2.
    await h.emit("tool_result", {
      toolName: "terminal_start",
      details: { job: { version: 1, id: "j-wt" } },
    });
    await h.emit("tool_result", {
      toolName: "terminal_read",
      input: { id: "j-wt" },
      details: {
        job: {
          version: 1,
          id: "j-wt",
          command: "npm run check",
          cwd: createdWt,
          status: "exited",
          exit_code: 0,
          signal: null,
          cleanup_error: null,
          interacted: false,
          owner: "agent",
          before: currentWtRev,
          after: currentWtRev,
          output: "ok",
        },
      },
    });

    // Mutate worktree revision before empirical_research_record runs.
    currentWtRev = { head: "abc1234", fingerprint: "wt-fp2" };

    const res = await h.tools.get("empirical_research_record").execute(
      "call-revcheck",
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
    assert.deepEqual(gateCalls, [createdWt], "stale worktree job must not skip gate");
  });

  it("reuses shared worktree (dirty state + subdir cwd), runs worktreeSetup, fails closed on setup error, and rejects unchanged worktrees", async (t) => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "agents-wt-real-"));
    const agentDir = mkdtempSync(path.join(os.tmpdir(), "agents-wt-agentdir-"));
    t.after(() => {
      rmSync(repo, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    });

    const git = (...args) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    mkdirSync(path.join(repo, "sub", ".pi"), { recursive: true });
    writeFileSync(path.join(repo, "tracked.txt"), "base\n");
    writeFileSync(path.join(repo, "sub", "app.txt"), "v1\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "init");

    // Dirty tracked edit + untracked file in subdir
    writeFileSync(path.join(repo, "tracked.txt"), "dirty-tracked\n");
    writeFileSync(path.join(repo, "sub", "untracked.txt"), "dirty-untracked\n");

    const subCwd = path.join(repo, "sub");
    writeProjectFiles(subCwd);
    // 1) Failing worktreeSetup must fail closed and remove the worktree.
    writeFileSync(
      path.join(subCwd, ".pi", "pi-extensions.json"),
      JSON.stringify({ agents: { worktreeSetup: "exit 17" } }),
    );

    const commands = new Map();
    const tools = new Map();
    const notes = [];
    const messages = [];
    let activeTools = ["read"];
    const pi = {
      registerCommand: (name, def) => commands.set(name, def),
      registerTool: (def) => tools.set(def.name, def),
      getActiveTools: () => [...activeTools],
      setActiveTools: (next) => {
        activeTools = [...next];
      },
      on: () => {},
      sendUserMessage: (text) => messages.push(text),
    };
    agents(pi, {
      research: {
        agentDir,
        runCommand: async (command, { cwd }) => {
          if (command === "exit 17") return { exitCode: 17, stdout: "", stderr: "setup boom" };
          if (command === "setup-ok") {
            // Confirm dirty state & subdir mapping exist inside worktree cwd.
            assert.equal(
              readFileSync(path.join(cwd, "..", "tracked.txt"), "utf8"),
              "dirty-tracked\n",
            );
            assert.equal(
              readFileSync(path.join(cwd, "untracked.txt"), "utf8"),
              "dirty-untracked\n",
            );
            return { exitCode: 0, stdout: "setup ok", stderr: "" };
          }
          if (command === "npm run check") return { exitCode: 0, stdout: "ok", stderr: "" };
          const val = cwd === subCwd ? 30 : 10;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ completed: 1, cached: 0, value: val }) + "\n",
            stderr: "",
          };
        },
      },
    });
    const ctx = {
      cwd: subCwd,
      isProjectTrusted: () => true,
      ui: { notify: (text, level) => notes.push({ text, level }) },
    };

    await commands.get("empirical-research").handler("Setup fails", ctx);
    assert.equal(messages.length, 0, "must not dispatch task when worktreeSetup fails");
    assert.ok(notes.some((n) => /worktreeSetup failed/i.test(n.text)));
    assert.equal(git("worktree", "list", "--porcelain").split("worktree ").length - 1, 1);

    // 2) Working worktreeSetup + unchanged worktree => treated as experiment not run (cant-tell).
    writeFileSync(
      path.join(subCwd, ".pi", "pi-extensions.json"),
      JSON.stringify({ agents: { worktreeSetup: "setup-ok" } }),
    );
    await commands.get("empirical-research").handler("Unchanged experiment", ctx);
    assert.equal(messages.length, 1);
    const unchangedRes = await tools.get("empirical_research_record").execute(
      "call-unchanged",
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
      ctx,
    );
    assert.match(unchangedRes.content[0].text, /Verdict: cant-tell/);
    assert.match(unchangedRes.content[0].text, /unchanged from its starting tree/i);
    assert.equal(git("worktree", "list", "--porcelain").split("worktree ").length - 1, 1);

    // 3) Working worktreeSetup + actual edit in worktree => experiment ran (proceed) & cleaned up.
    await commands.get("empirical-research").handler("Changed experiment", ctx);
    const wtMatch = /created for you at: ([^\n.]+(?:\.[^\s]+)*)/.exec(messages[1]);
    assert.ok(wtMatch, "prompt should include worktree cwd");
    const wtCwd = wtMatch[1].replace(/\.$/, "");
    assert.ok(existsSync(wtCwd));
    writeFileSync(path.join(wtCwd, "app.txt"), "v2-improved\n");

    const changedRes = await tools.get("empirical_research_record").execute(
      "call-changed",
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
      ctx,
    );
    assert.match(changedRes.content[0].text, /Verdict: proceed/);
    assert.equal(existsSync(wtCwd), false, "worktree cleaned up after verdict");
    assert.equal(git("worktree", "list", "--porcelain").split("worktree ").length - 1, 1);
  });
});
