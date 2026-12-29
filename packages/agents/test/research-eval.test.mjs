import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import agents from "../index.ts";

function setup(t, { trusted = true } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "agents-eval-e2e-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".pi", "runs"), { recursive: true });

  const commands = new Map();
  const notes = [];
  const messages = [];
  agents({
    registerCommand: (name, def) => commands.set(name, def),
    registerTool: () => {},
    on: () => {},
    sendUserMessage: (text, options) => messages.push({ text, options }),
  });

  const ctx = {
    cwd,
    isProjectTrusted: () => trusted,
    ui: { notify: (text, level) => notes.push({ text, level }) },
  };
  return { cwd, commands, notes, messages, ctx };
}

function seedPastDecisions(cwd) {
  writeFileSync(
    path.join(cwd, ".pi", "principles.md"),
    [
      "- **P1** [hard invariant]: Zero runtime dependencies.",
      "- P2: Prefer small pure modules.",
      "- P3: Unused stylistic principle.",
    ].join("\n"),
  );
  writeFileSync(
    path.join(cwd, ".pi", "runs", "decisions.tsv"),
    [
      "ts\tphase\tdecision\twhy\tevidence\tresult",
      "2026-12-20T10:00:00Z\tempirical-research\tdont-proceed: Add lodash helper\tHard invariant P1 broken\tpackage.json:1\tdont-proceed",
      "2026-12-21T11:00:00Z\tempirical-research\tproceed: Split parser into .mjs\tChecks green\tpackages/agents/index.ts:1\tproceed",
    ].join("\n") + "\n",
  );
}

describe("/empirical-research eval end-to-end", () => {
  it("builds and freezes cases from past decisions, refusing to overwrite frozen cases", async (t) => {
    const h = setup(t, { trusted: true });
    seedPastDecisions(h.cwd);

    await h.commands.get("empirical-research").handler("eval build", h.ctx);
    const casesPath = path.join(h.cwd, ".pi", "runs", "eval-cases.json");
    assert.equal(existsSync(casesPath), true);
    const frozen = JSON.parse(readFileSync(casesPath, "utf8"));
    assert.equal(frozen.cases.length, 2);
    assert.equal(typeof frozen.casesHash, "string");
    assert.equal(h.notes[0].level, "info");
    assert.match(h.notes[0].text, /Froze 2 eval case/);

    // Second build refuses to overwrite frozen cases (no reruns to improve result).
    await h.commands.get("empirical-research").handler("eval build", h.ctx);
    assert.equal(h.notes[1].level, "error");
    assert.match(h.notes[1].text, /already frozen/i);
  });

  it("grades blinded transcripts, reports agreement per case, and flags zero-lift principles", async (t) => {
    const h = setup(t, { trusted: true });
    seedPastDecisions(h.cwd);
    await h.commands.get("empirical-research").handler("eval build", h.ctx);

    const frozen = JSON.parse(
      readFileSync(path.join(h.cwd, ".pi", "runs", "eval-cases.json"), "utf8"),
    );
    const [c1, c2] = frozen.cases;

    const transcriptsPath = path.join(h.cwd, ".pi", "runs", "eval-transcripts.json");
    writeFileSync(
      transcriptsPath,
      JSON.stringify({
        casesHash: frozen.casesHash,
        blindedRuns: [
          {
            caseId: c1.id,
            variant: "without-files",
            verdict: "proceed",
            citedPrinciples: [],
          },
          {
            caseId: c1.id,
            variant: "with-files",
            verdict: "dont-proceed",
            citedPrinciples: ["P1"],
          },
          {
            caseId: c2.id,
            variant: "without-files",
            verdict: "proceed",
            citedPrinciples: [],
          },
          {
            caseId: c2.id,
            variant: "with-files",
            verdict: "proceed",
            citedPrinciples: ["P2"],
          },
        ],
      }),
    );

    await h.commands.get("empirical-research").handler(`eval grade ${transcriptsPath}`, h.ctx);
    const report = h.notes.at(-1).text;
    assert.ok(report.includes("Without files: 1/2 (50%)"));
    assert.ok(report.includes("With files: 2/2 (100%)"));
    assert.match(report, /Never used: P3/);
    assert.match(report, /Never changed an answer: P2/);
    assert.match(report, /No automatic autonomy switch/i);
  });

  it("refuses --live without explicit confirmation and enforces strict caps, and fails closed when untrusted", async (t) => {
    const h = setup(t, { trusted: true });
    seedPastDecisions(h.cwd);

    await h.commands.get("empirical-research").handler("eval --live", h.ctx);
    assert.equal(h.notes[0].level, "error");
    assert.match(h.notes[0].text, /explicit confirmation|--confirm/i);
    assert.equal(h.messages.length, 0);

    await h.commands
      .get("empirical-research")
      .handler("eval --live --confirm --max-runs 20", h.ctx);
    assert.equal(h.notes[1].level, "error");
    assert.match(h.notes[1].text, /cap|8/i);
    assert.equal(h.messages.length, 0);

    const u = setup(t, { trusted: false });
    seedPastDecisions(u.cwd);
    await u.commands.get("empirical-research").handler("eval build", u.ctx);
    assert.equal(u.notes[0].level, "error");
    assert.match(u.notes[0].text, /not trusted/i);
  });
});
