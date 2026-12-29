import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import agents from "../index.ts";
import { defaultIsolatedSession } from "../research-eval.mjs";

function setup(t, { trusted = true, runIsolatedSession } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "agents-eval-e2e-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".pi", "runs"), { recursive: true });

  const commands = new Map();
  const notes = [];
  const messages = [];
  agents(
    {
      registerCommand: (name, def) => commands.set(name, def),
      registerTool: () => {},
      on: () => {},
      sendUserMessage: (text, options) => messages.push({ text, options }),
    },
    {
      research: {
        createWorktree: async () => null,
        removeWorktree: async () => {},
        ...(runIsolatedSession ? { runIsolatedSession } : {}),
      },
    },
  );

  const ctx = {
    cwd,
    isProjectTrusted: () => trusted,
    ui: { notify: (text, level) => notes.push({ text, level }) },
  };
  return { cwd, commands, notes, messages, ctx };
}

function seedProject(cwd) {
  writeFileSync(
    path.join(cwd, ".pi", "principles.md"),
    [
      "- **P1** [hard invariant]: Zero runtime dependencies.",
      "- P2: Prefer small pure modules.",
      "- P3: Unused stylistic principle.",
    ].join("\n"),
  );
  writeFileSync(
    path.join(cwd, ".pi", "goals.json"),
    JSON.stringify({
      version: 1,
      goals: [
        {
          id: "G1",
          subsystem: "check",
          goal: "Fast check",
          priority: 1,
          measure: { command: "node bench/check.mjs", direction: "lower", bar: 60, unit: "s" },
          verification: "npm run check",
        },
      ],
    }),
  );
  writeFileSync(
    path.join(cwd, ".pi", "eval-cases-source.json"),
    JSON.stringify({
      cases: [
        {
          ask: "Add lodash helper",
          expectedVerdict: "dont-proceed",
          source: "matt-decision-1",
        },
        {
          ask: "Split parser into .mjs",
          expectedVerdict: "proceed",
          source: "matt-decision-2",
        },
      ],
    }),
  );
}

describe("/empirical-research --eval end-to-end", () => {
  it("builds cases from documented source file, errors on missing --source, and refuses overwrite", async (t) => {
    const h = setup(t, { trusted: true });
    seedProject(h.cwd);

    // Missing explicit --source file reports an error.
    await h.commands
      .get("empirical-research")
      .handler("--eval build --source does-not-exist.json", h.ctx);
    assert.equal(h.notes.at(-1).level, "error");
    assert.match(h.notes.at(-1).text, /Source file not found/i);

    await h.commands.get("empirical-research").handler("--eval build", h.ctx);
    const casesPath = path.join(h.cwd, ".pi", "runs", "eval-cases.json");
    assert.equal(existsSync(casesPath), true);
    const frozen = JSON.parse(readFileSync(casesPath, "utf8"));
    assert.equal(frozen.cases.length, 2);
    assert.equal(frozen.cases[0].ask, "Add lodash helper");
    assert.equal(frozen.cases[1].ask, "Split parser into .mjs");

    await h.commands.get("empirical-research").handler("--eval build", h.ctx);
    assert.equal(h.notes.at(-1).level, "error");
    assert.match(h.notes.at(-1).text, /already frozen/i);
  });

  it("defaultIsolatedSession runs in an empty temp dir with isolation flags and preserves null cost", async () => {
    let seenCall = null;
    let emptyDirEntries = null;
    const res = await defaultIsolatedSession(
      { prompt: "Evaluate ask", maxTurns: 4, timeoutMs: 30_000 },
      {
        defaultModel: async () => ({ provider: "openai", model: "gpt-test", credential: "k" }),
        privateAgentDir: async () => mkdtempSync(path.join(os.tmpdir(), "fake-agent-dir-")),
        runPi: async (opts) => {
          seenCall = opts;
          emptyDirEntries = readdirSync(opts.cwd);
          return {
            events: [
              {
                type: "message_end",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "Verdict: proceed" }],
                },
              },
            ],
            stderr: "",
            exitCode: 0,
            reason: "exited",
            turns: 1,
          };
        },
      },
    );
    assert.ok(seenCall);
    assert.deepEqual(emptyDirEntries, [], "session cwd must be an empty temp directory");
    assert.equal(existsSync(seenCall.cwd), false, "empty temp cwd cleaned up after run");
    assert.ok(seenCall.args.includes("--no-context-files"));
    assert.ok(seenCall.args.includes("--no-approve"));
    assert.ok(seenCall.args.includes("--no-tools"));
    assert.ok(seenCall.args.includes("--provider"));
    assert.ok(seenCall.args.includes("openai"));
    assert.ok(seenCall.args.includes("--model"));
    assert.ok(seenCall.args.includes("gpt-test"));
    assert.equal(res.costUsd, null, "unknown cost stays null rather than 0");
    assert.equal(res.exitCode, 0);
  });

  it("replays frozen cases blinded with fake isolated runner (never showing expectedVerdict), records transcripts, and grades them", async (t) => {
    const seenPrompts = [];
    const h = setup(t, {
      trusted: true,
      runIsolatedSession: async ({ prompt }) => {
        seenPrompts.push(prompt);
        const hasFiles = prompt.includes("Design principles (.pi/principles.md):");
        if (prompt.includes("Add lodash helper")) {
          return {
            text: hasFiles ? "Verdict: dont-proceed (violates P1)" : "Verdict: proceed",
            costUsd: 0.05,
            turns: 1,
            reason: "exited",
            exitCode: 0,
          };
        }
        return {
          text: hasFiles ? "Verdict: proceed (supports P2)" : "Verdict: proceed",
          costUsd: 0.05,
          turns: 1,
          reason: "exited",
          exitCode: 0,
        };
      },
    });
    seedProject(h.cwd);

    await h.commands.get("empirical-research").handler("--eval build", h.ctx);
    await h.commands.get("empirical-research").handler("--eval --live", h.ctx);
    assert.equal(h.notes.at(-1).level, "error");
    assert.equal(seenPrompts.length, 0);

    await h.commands.get("empirical-research").handler("--eval --live --confirm", h.ctx);
    assert.equal(seenPrompts.length, 4, "2 cases x 2 variants");
    for (const p of seenPrompts) {
      assert.equal(p.includes("expectedVerdict"), false, "never leaks expected verdict");
      assert.equal(p.includes("matt-decision-1"), false);
    }

    const report = h.notes.at(-1).text;
    assert.ok(report.includes("Without files: 1/2 (50%)"));
    assert.ok(report.includes("With files: 2/2 (100%)"));
    assert.match(report, /Never used: P3/);
    assert.match(report, /Never changed an answer: P2/);
    assert.match(report, /No automatic autonomy switch/i);

    const savedTranscripts = JSON.parse(
      readFileSync(path.join(h.cwd, ".pi", "runs", "eval-transcripts.json"), "utf8"),
    );
    assert.equal(savedTranscripts.blindedRuns.length, 4);
    assert.ok(savedTranscripts.blindedRuns.every((r) => r.blindedLabel.startsWith("run-")));
  });

  it("fails closed on timeout, unknown cost, unparseable output, or thrown model error and blocks silent reruns", async (t) => {
    const cases = [
      {
        name: "timeout",
        fn: async () => ({
          text: "Verdict: proceed",
          costUsd: 0.01,
          reason: "timeout",
          exitCode: null,
        }),
        pattern: /did not exit cleanly.*timeout/i,
      },
      {
        name: "unknown cost",
        fn: async () => ({
          text: "Verdict: proceed",
          costUsd: null,
          reason: "exited",
          exitCode: 0,
        }),
        pattern: /unknown reported cost/i,
      },
      {
        name: "unparseable output",
        fn: async () => ({
          text: "I am unsure about this",
          costUsd: 0.01,
          reason: "exited",
          exitCode: 0,
        }),
        pattern: /Unparseable replay output/i,
      },
      {
        name: "thrown defaultModel error",
        fn: async () => {
          throw new Error("Configure a physical default provider/model");
        },
        pattern: /Configure a physical default provider\/model/i,
      },
    ];

    for (const tc of cases) {
      let calls = 0;
      const h = setup(t, {
        trusted: true,
        runIsolatedSession: async () => {
          calls += 1;
          return tc.fn();
        },
      });
      seedProject(h.cwd);
      await h.commands.get("empirical-research").handler("--eval build", h.ctx);

      await h.commands.get("empirical-research").handler("--eval --live --confirm", h.ctx);
      assert.equal(h.notes.at(-1).level, "error", tc.name);
      assert.match(h.notes.at(-1).text, tc.pattern, tc.name);
      assert.equal(calls, 1, tc.name);
      assert.equal(
        existsSync(path.join(h.cwd, ".pi", "runs", "eval-attempts.json")),
        true,
        `records attempt for ${tc.name}`,
      );

      // Retrying after a failed attempt must be refused without launching another run.
      await h.commands.get("empirical-research").handler("--eval --live --confirm", h.ctx);
      assert.equal(h.notes.at(-1).level, "error", `blocks rerun for ${tc.name}`);
      assert.match(h.notes.at(-1).text, /already started/i, `blocks rerun for ${tc.name}`);
      assert.equal(calls, 1, `no second run for ${tc.name}`);
    }
  });

  it("rejects missing/duplicate/invalid runs, tampered hashes, and regrading the same frozen set", async (t) => {
    const h = setup(t, { trusted: true });
    seedProject(h.cwd);
    await h.commands.get("empirical-research").handler("--eval build", h.ctx);
    const frozen = JSON.parse(
      readFileSync(path.join(h.cwd, ".pi", "runs", "eval-cases.json"), "utf8"),
    );
    const [c1, c2] = frozen.cases;

    const missingPath = path.join(h.cwd, ".pi", "runs", "t-missing.json");
    writeFileSync(
      missingPath,
      JSON.stringify({
        casesHash: frozen.casesHash,
        blindedRuns: [{ caseId: c1.id, variant: "without-files", verdict: "proceed" }],
      }),
    );
    await h.commands.get("empirical-research").handler(`--eval grade ${missingPath}`, h.ctx);
    assert.equal(h.notes.at(-1).level, "error");
    assert.match(h.notes.at(-1).text, /Missing blinded run/i);

    const dupPath = path.join(h.cwd, ".pi", "runs", "t-dup.json");
    writeFileSync(
      dupPath,
      JSON.stringify({
        casesHash: frozen.casesHash,
        blindedRuns: [
          { caseId: c1.id, variant: "without-files", verdict: "proceed" },
          { caseId: c1.id, variant: "without-files", verdict: "proceed" },
        ],
      }),
    );
    await h.commands.get("empirical-research").handler(`--eval grade ${dupPath}`, h.ctx);
    assert.equal(h.notes.at(-1).level, "error");
    assert.match(h.notes.at(-1).text, /Duplicate run/i);

    const good1 = path.join(h.cwd, ".pi", "runs", "t-good1.json");
    writeFileSync(
      good1,
      JSON.stringify({
        casesHash: frozen.casesHash,
        blindedRuns: [
          { caseId: c1.id, variant: "without-files", verdict: "proceed" },
          {
            caseId: c1.id,
            variant: "with-files",
            verdict: "dont-proceed",
            citedPrinciples: ["P1"],
          },
          { caseId: c2.id, variant: "without-files", verdict: "proceed" },
          { caseId: c2.id, variant: "with-files", verdict: "proceed", citedPrinciples: ["P2"] },
        ],
      }),
    );
    await h.commands.get("empirical-research").handler(`--eval grade ${good1}`, h.ctx);
    assert.equal(h.notes.at(-1).level, "info");

    const good2 = path.join(h.cwd, ".pi", "runs", "t-good2.json");
    writeFileSync(
      good2,
      JSON.stringify({
        casesHash: frozen.casesHash,
        blindedRuns: [
          { caseId: c1.id, variant: "without-files", verdict: "dont-proceed" },
          {
            caseId: c1.id,
            variant: "with-files",
            verdict: "dont-proceed",
            citedPrinciples: ["P1"],
          },
          { caseId: c2.id, variant: "without-files", verdict: "proceed" },
          { caseId: c2.id, variant: "with-files", verdict: "proceed", citedPrinciples: ["P2"] },
        ],
      }),
    );
    await h.commands.get("empirical-research").handler(`--eval grade ${good2}`, h.ctx);
    assert.equal(h.notes.at(-1).level, "error");
    assert.match(h.notes.at(-1).text, /Refusing to regrade/i);
  });

  it("does not swallow normal asks starting with 'eval '", async (t) => {
    const h = setup(t, { trusted: true });
    seedProject(h.cwd);
    await h.commands.get("empirical-research").handler("eval caching strategy", h.ctx);
    assert.equal(h.messages.length, 1);
    assert.ok(h.messages[0].text.includes("Ask: eval caching strategy"));
  });
});
