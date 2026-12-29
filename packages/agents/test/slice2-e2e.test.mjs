import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  clearActiveResearchContext,
  getActiveResearchContext,
  injectResearchContext,
} from "../../../shared/research-context.mjs";
import agents from "../index.ts";

function setupFakePi(t, { trusted = true, trailLoaded = false } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "agents-slice2-e2e-"));
  t.after(() => {
    clearActiveResearchContext();
    rmSync(cwd, { recursive: true, force: true });
  });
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
    // decision_log is a deferred tool, so it appears in getAllTools(), not getActiveTools().
    getActiveTools: () => ["read", "bash"],
    getAllTools: () => (trailLoaded ? [{ name: "decision_log" }] : []),
    setActiveTools: () => {},
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  };

  agents(pi, {
    research: {
      createWorktree: async (c) => {
        const wt = path.join(c, ".fake-wt-s2");
        mkdirSync(wt, { recursive: true });
        return wt;
      },
      removeWorktree: async () => {},
      runCommand: async (command, { cwd: cmdCwd }) => {
        if (command === "npm run check") return { exitCode: 0, stdout: "ok", stderr: "" };
        const val = cmdCwd.includes(".fake-wt-s2") ? 15 : 30;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ completed: 1, cached: 0, value: val }) + "\n",
          stderr: "",
        };
      },
    },
  });

  const ctx = {
    cwd,
    isProjectTrusted: () => trusted,
    sessionManager: { getSessionId: () => "sess-slice2" },
    ui: { notify: (text, level) => notes.push({ text, level }) },
  };

  return { cwd, commands, tools, handlers, notes, messages, ctx };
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

describe("Slice 2 end-to-end through registered commands, tool, and subagent context", () => {
  it("/design-principles draft and /project-goals draft point at real sources (/mine, quality-feedback, decisions.tsv, AGENTS.md)", async (t) => {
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
    assert.ok(h.messages[0].text.includes("/mine"));
    assert.ok(h.messages[0].text.includes("quality-feedback"));
    assert.equal(h.messages[0].text.includes("corrections.jsonl"), false);
    assert.equal(existsSync(path.join(h.cwd, ".pi", "principles.md")), false);
    assert.equal(existsSync(path.join(h.cwd, ".pi", "goals.json")), false);
  });

  it("sets active research context for subagent briefs (inserting into **Context** and falling back to all when unnamed) and clears it after finish", async (t) => {
    const h = setupFakePi(t, { trusted: true });
    writeProjectFiles(h.cwd);

    // Outside /empirical-research: no active research context.
    assert.equal(getActiveResearchContext(), null);

    // During /empirical-research: context is active and injects into **Context**.
    await h.commands.get("empirical-research").handler("Evaluate parser change", h.ctx);
    const activeCtx = getActiveResearchContext();
    assert.ok(activeCtx);

    const briefWithContext =
      "**Goal**: Prototype parser.\n**Context**: Existing code in parser.mjs.\n**Done when**: tests pass.";
    const enriched = injectResearchContext(briefWithContext, activeCtx);
    assert.ok(enriched.includes("**Context**: Existing code in parser.mjs."));
    assert.ok(enriched.includes("P1 [hard invariant]"));
    assert.ok(enriched.includes("G1 (priority 1, check)"));
    assert.ok(
      enriched.includes("G2 (priority 2, startup)"),
      "falls back to all goals when none named",
    );

    await h.commands.get("empirical-research").handler("stop", h.ctx);
    assert.equal(getActiveResearchContext(), null, "cleared after run ends");
  });

  it("empirical_research_record detects deferred decision_log via getAllTools() and appends checked evidence to decisions.tsv", async (t) => {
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
        experiment: { ran: true, evidence: ".pi/goals.json:1" },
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
        experiment: { ran: true, evidence: ".pi/goals.json:1" },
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
    const h = setupFakePi(t, { trusted: true });
    writeProjectFiles(h.cwd);
    const before = readFileSync(path.join(h.cwd, ".pi", "principles.md"), "utf8");
    await h.commands.get("prose-audit").handler("principles", h.ctx);
    assert.equal(h.messages.length, 0);
    assert.equal(h.notes[0].level, "warning");
    assert.ok(h.notes[0].text.includes("Enforceable"));
    assert.equal(readFileSync(path.join(h.cwd, ".pi", "principles.md"), "utf8"), before);
  });
  it("preserves special replacement tokens ($&, $', $`, $1) and matches only explicit ids/subsystems", () => {
    const context = {
      ask: "Improve latency",
      principles: [
        { id: "P1", hardInvariant: true, text: "Never break $& or $' or $` or $1 tokens." },
        { id: "P2", hardInvariant: false, text: "Keep modules focused and clean." },
        { id: "P3", hardInvariant: false, text: "Router stays deterministic." },
      ],
      goals: [
        {
          id: "G1",
          subsystem: "router",
          goal: "Fast routing",
          priority: 1,
          measure: { command: "echo 1", direction: "lower", bar: 10, unit: "ms" },
        },
        {
          id: "G2",
          subsystem: "parser",
          goal: "Fast parsing",
          priority: 2,
          measure: { command: "echo 1", direction: "lower", bar: 20, unit: "ms" },
        },
      ],
    };

    // Replacement tokens must not corrupt the brief.
    const brief =
      "**Task**\nCheck this.\n\n**Context**\nExisting context line.\n\n**Output**\nReport.";
    const injected = injectResearchContext(brief, context);
    assert.ok(injected.includes("Never break $& or $' or $` or $1 tokens."));
    assert.ok(injected.includes("Existing context line."));
    assert.ok(injected.includes("**Output**"));

    // Loose 5-letter word ("modules") without id or subsystem falls back to all principles and goals.
    const looseBrief = "**Task**\nRefactor modules cleanly.\n\n**Context**\nNone.";
    const looseInjected = injectResearchContext(looseBrief, context);
    assert.ok(looseInjected.includes("- P1 [hard invariant]:"));
    assert.ok(looseInjected.includes("- P2:"));
    assert.ok(looseInjected.includes("- P3:"));
    assert.ok(looseInjected.includes("- G1 (priority 1, router):"));
    assert.ok(looseInjected.includes("- G2 (priority 2, parser):"));

    // Explicit subsystem match ("router") selects router goal + matching principle + hard invariants, excluding P2 & G2.
    const subBrief = "**Task**\nTune router dispatch.\n\n**Context**\nNone.";
    const subInjected = injectResearchContext(subBrief, context);
    assert.ok(subInjected.includes("- P1 [hard invariant]:"));
    assert.ok(subInjected.includes("- P3:"));
    assert.equal(subInjected.includes("- P2:"), false);
    assert.ok(subInjected.includes("- G1 (priority 1, router):"));
    assert.equal(subInjected.includes("- G2 (priority 2, parser):"), false);
  });
  it("records verdict to trail via runGit fallback when trail is loaded and pi.exec is absent", async (t) => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "agents-trail-fallback-"));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = (...args) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    mkdirSync(path.join(repo, ".pi"), { recursive: true });
    writeFileSync(
      path.join(repo, ".pi", "principles.md"),
      "- **P1** [hard invariant]: Zero runtime dependencies.\n",
    );
    writeFileSync(
      path.join(repo, ".pi", "goals.json"),
      JSON.stringify({
        version: 1,
        goals: [
          {
            id: "G1",
            subsystem: "check",
            goal: "Checks stay fast",
            priority: 1,
            measure: { command: "echo ok", direction: "lower", bar: 60, unit: "s" },
            verification: "echo ok",
          },
        ],
      }),
    );
    writeFileSync(
      path.join(repo, ".pi", "pi-extensions.json"),
      JSON.stringify({ agents: { allowExperiments: false } }),
    );
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "init");
    const headSha = git("rev-parse", "--short", "HEAD").trim();

    const commands = new Map();
    const tools = new Map();
    const notes = [];
    // Deliberately omit pi.exec so trail evidence verification exercises the runGit fallback.
    agents({
      registerCommand: (name, def) => commands.set(name, def),
      registerTool: (def) => tools.set(def.name, def),
      getAllTools: () => [{ name: "decision_log" }],
      getActiveTools: () => ["read"],
      setActiveTools: () => {},
      on: () => {},
      sendUserMessage: () => {},
    });
    const ctx = {
      cwd: repo,
      isProjectTrusted: () => true,
      ui: { notify: (text, level) => notes.push({ text, level }) },
    };

    // Valid commit SHA -> runGit returns { code: 0 }, checkEvidence passes.
    await commands.get("empirical-research").handler("Verify valid commit fallback", ctx);
    const okRes = await tools.get("empirical_research_record").execute(
      "call-trail-ok",
      {
        principleChecks: [{ id: "P1", status: "supports" }],
        goalChecks: [{ id: "G1", status: "supports" }],
        experiment: { ran: false, evidence: headSha },
      },
      undefined,
      undefined,
      ctx,
    );
    assert.match(okRes.content[0].text, /Trail:/);
    assert.equal(okRes.content[0].text.includes("is not a commit"), false);
    const tsv = readFileSync(path.join(repo, ".pi", "runs", "decisions.tsv"), "utf8");
    assert.ok(tsv.includes("Verify valid commit fallback"));

    // Missing commit SHA -> runGit returns non-zero { code }, checkEvidence flags it.
    await commands.get("empirical-research").handler("Verify missing commit fallback", ctx);
    const badRes = await tools.get("empirical_research_record").execute(
      "call-trail-bad",
      {
        principleChecks: [{ id: "P1", status: "supports" }],
        goalChecks: [{ id: "G1", status: "supports" }],
        experiment: { ran: false, evidence: "deadbeef1234" },
      },
      undefined,
      undefined,
      ctx,
    );
    assert.match(badRes.content[0].text, /deadbeef1234 is not a commit in this repository/);
  });
});
