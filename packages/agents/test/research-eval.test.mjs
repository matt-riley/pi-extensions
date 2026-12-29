import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import agents from "../index.ts";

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
      ],
    }),
  );
  writeFileSync(
    path.join(cwd, ".pi", "runs", "decisions.tsv"),
    [
      "ts\tphase\tdecision\twhy\tevidence\tresult",
      // Unconfirmed extension self-verdict MUST be excluded (non-circular).
      "2026-12-20T10:00:00Z\tempirical-research\tproceed: Self verdict\tAuto\tpackage.json:1\tproceed",
      // User-confirmed decision IS included.
      "2026-12-21T11:00:00Z\tuser-decision\tproceed: Split parser into .mjs\tMatt merged PR\tpackages/agents/index.ts:1\tproceed",
    ].join("\n") + "\n",
  );
}

describe("/empirical-research --eval end-to-end", () => {
  it("builds non-circular cases from explicit source + user decisions (excluding unconfirmed self rows) and refuses overwrite", async (t) => {
    const h = setup(t, { trusted: true });
    seedProject(h.cwd);

    await h.commands.get("empirical-research").handler("--eval build", h.ctx);
    const casesPath = path.join(h.cwd, ".pi", "runs", "eval-cases.json");
    assert.equal(existsSync(casesPath), true);
    const frozen = JSON.parse(readFileSync(casesPath, "utf8"));
    assert.equal(frozen.cases.length, 2, "excludes unconfirmed empirical-research row");
    assert.equal(frozen.cases[0].ask, "Add lodash helper");
    assert.equal(frozen.cases[1].ask, "Split parser into .mjs");

    await h.commands.get("empirical-research").handler("--eval build", h.ctx);
    assert.equal(h.notes[1].level, "error");
    assert.match(h.notes[1].text, /already frozen/i);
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
          };
        }
        return {
          text: hasFiles ? "Verdict: proceed (supports P2)" : "Verdict: proceed",
          costUsd: 0.05,
          turns: 1,
          reason: "exited",
        };
      },
    });
    seedProject(h.cwd);

    await h.commands.get("empirical-research").handler("--eval build", h.ctx);
    // Refuses --live without --confirm.
    await h.commands.get("empirical-research").handler("--eval --live", h.ctx);
    assert.equal(h.notes.at(-1).level, "error");
    assert.equal(seenPrompts.length, 0);

    // Runs real blinded replay when confirmed.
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

  it("rejects missing/duplicate/invalid runs, tampered hashes, and regrading the same frozen set", async (t) => {
    const h = setup(t, { trusted: true });
    seedProject(h.cwd);
    await h.commands.get("empirical-research").handler("--eval build", h.ctx);
    const frozen = JSON.parse(
      readFileSync(path.join(h.cwd, ".pi", "runs", "eval-cases.json"), "utf8"),
    );
    const [c1, c2] = frozen.cases;

    // Missing run rejected.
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

    // Duplicate run rejected.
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

    // Valid grading succeeds once, then regrading with different transcripts is rejected.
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
