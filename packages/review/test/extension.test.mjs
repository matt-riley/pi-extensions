import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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
