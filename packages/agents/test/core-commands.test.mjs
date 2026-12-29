import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import agents from "../index.ts";

function setup(t, { trusted = true } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "agents-core-cmd-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  const commands = new Map();
  const notes = [];
  const messages = [];
  const pi = {
    registerCommand: (name, def) => commands.set(name, def),
    registerTool: () => {},
    on: () => {},
    sendUserMessage: (text, options) => messages.push({ text, options }),
  };
  agents(pi);
  const ctx = {
    cwd,
    isProjectTrusted: () => trusted,
    ui: { notify: (text, level) => notes.push({ text, level }) },
  };
  return { cwd, commands, notes, messages, ctx };
}

function writeValidFiles(
  cwd,
  measureCmd = 'node -e "console.log(JSON.stringify({completed:1,cached:0,value:12}))"',
) {
  writeFileSync(
    path.join(cwd, ".pi", "principles.md"),
    "- **P1** [hard invariant]: Zero runtime dependencies.\n- P2: Keep modules small.\n",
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
          goal: "Fast checks",
          priority: 1,
          measure: { command: measureCmd, direction: "lower", bar: 60, unit: "s" },
          verification: "npm run check",
        },
      ],
    }),
  );
}

describe("core commands in packages/agents", () => {
  it("registers /design-principles, /project-goals, and /empirical-research", (t) => {
    const h = setup(t);
    assert.ok(h.commands.has("design-principles"));
    assert.ok(h.commands.has("project-goals"));
    assert.ok(h.commands.has("empirical-research"));
  });

  it("/design-principles shows validated principles and fails closed when untrusted", async (t) => {
    const h = setup(t, { trusted: true });
    writeValidFiles(h.cwd);
    await h.commands.get("design-principles").handler("", h.ctx);
    assert.equal(h.notes.length, 1);
    assert.equal(h.notes[0].level, "info");
    assert.match(h.notes[0].text, /P1 \[hard invariant\]/);
    assert.match(h.notes[0].text, /Validation: OK/);

    const u = setup(t, { trusted: false });
    writeValidFiles(u.cwd);
    await u.commands.get("design-principles").handler("", u.ctx);
    assert.equal(u.notes[0].level, "error");
    assert.match(u.notes[0].text, /not trusted/i);
  });

  it("/project-goals shows validated goals and /project-goals measure runs each goal once", async (t) => {
    const h = setup(t, { trusted: true });
    writeValidFiles(h.cwd);
    await h.commands.get("project-goals").handler("", h.ctx);
    assert.equal(h.notes[0].level, "info");
    assert.match(h.notes[0].text, /G1/);
    assert.match(h.notes[0].text, /Validation: OK/);

    await h.commands.get("project-goals").handler("measure", h.ctx);
    assert.equal(h.notes[1].level, "info");
    assert.match(h.notes[1].text, /G1: PASS — 12 s/);
  });

  it("/empirical-research fails closed to cant-tell when untrusted or files missing, and dispatches when valid", async (t) => {
    const u = setup(t, { trusted: false });
    writeValidFiles(u.cwd);
    await u.commands.get("empirical-research").handler("Should we add a cache?", u.ctx);
    assert.equal(u.messages.length, 0);
    assert.equal(u.notes[0].level, "error");
    assert.match(u.notes[0].text, /can't tell/i);

    const h = setup(t, { trusted: true });
    await h.commands.get("empirical-research").handler("Should we add a cache?", h.ctx);
    assert.equal(h.messages.length, 0);
    assert.equal(h.notes[0].level, "error");
    assert.match(h.notes[0].text, /can't tell/i);

    writeValidFiles(h.cwd);
    await h.commands.get("empirical-research").handler("Should we add a cache?", h.ctx);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].text, /Should we add a cache?/);
    assert.match(h.messages[0].text, /P1 \[hard invariant\]/);
    assert.match(h.messages[0].text, /G1/);
    assert.match(h.messages[0].text, /empirical_research_record/);
  });
});
