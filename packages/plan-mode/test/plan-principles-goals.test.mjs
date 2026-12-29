import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return {
        url: "data:text/javascript,export function getAgentDir(){return '/tmp/pi-agent';}",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { default: planMode } = await import("../index.ts");

function setupPlan(t, { trusted = true, includeSetting = null } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "plan-core-files-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".pi"), { recursive: true });

  writeFileSync(
    path.join(cwd, ".pi", "principles.md"),
    "- **P1** [hard invariant]: Zero runtime dependencies.\n",
  );
  writeFileSync(
    path.join(cwd, ".pi", "goals.json"),
    JSON.stringify({
      version: 1,
      goals: [
        {
          id: "G1",
          subsystem: "check",
          goal: "Keep check fast",
          priority: 1,
          measure: { command: "node bench/check.mjs", direction: "lower", bar: 60, unit: "s" },
          verification: "npm run check",
        },
      ],
    }),
  );

  if (includeSetting !== null) {
    writeFileSync(
      path.join(cwd, ".pi", "pi-extensions.json"),
      JSON.stringify({ planMode: { includePrinciplesAndGoals: includeSetting } }),
    );
  }

  const commands = new Map();
  const handlers = new Map();
  const messages = [];
  const notes = [];
  const pi = {
    registerCommand: (name, def) => commands.set(name, def),
    registerTool: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    on: (name, fn) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    sendUserMessage: (text, options) => messages.push({ text, options }),
    getActiveTools: () => ["read", "bash"],
    getAllTools: () => [],
    setActiveTools: () => {},
  };

  planMode(pi);

  const ctx = {
    cwd,
    isProjectTrusted: () => trusted,
    ui: {
      notify: (text, level) => notes.push({ text, level }),
      setStatus: () => {},
      setWidget: () => {},
    },
  };

  const runBeforeStart = async () => {
    const event = { systemPromptOptions: { sections: {} } };
    for (const fn of handlers.get("before_agent_start") ?? []) {
      await fn(event, ctx);
    }
    return event.systemPromptOptions.sections;
  };

  return { cwd, commands, ctx, notes, runBeforeStart };
}

describe("plan-mode opt-in includePrinciplesAndGoals setting", () => {
  it("is off by default and does not inject principles or goals into /plan", async (t) => {
    const h = setupPlan(t, { trusted: true, includeSetting: null });
    await h.commands.get("plan").handler("Plan a refactor", h.ctx);
    const sections = await h.runBeforeStart();
    const combined = Object.values(sections).join("\n");
    assert.equal(combined.includes("Zero runtime dependencies"), false);
    assert.equal(combined.includes("Keep check fast"), false);
  });

  it("includes principles and goals in /plan when opted in on a trusted project, and never outside plan mode", async (t) => {
    const h = setupPlan(t, { trusted: true, includeSetting: true });

    // Outside plan mode: nothing injected.
    const outside = await h.runBeforeStart();
    assert.equal(Object.values(outside).join("\n").includes("Zero runtime dependencies"), false);

    // Inside /plan: included.
    await h.commands.get("plan").handler("Plan a refactor", h.ctx);
    const inside = await h.runBeforeStart();
    const combined = Object.values(inside).join("\n");
    assert.ok(combined.includes("P1 [hard invariant]: Zero runtime dependencies."));
    assert.ok(combined.includes("G1 (priority 1, check): Keep check fast"));
  });

  it("ignores project opt-in and refuses to read files when project is untrusted", async (t) => {
    const u = setupPlan(t, { trusted: false, includeSetting: true });
    await u.commands.get("plan").handler("Plan a refactor", u.ctx);
    const sections = await u.runBeforeStart();
    const combined = Object.values(sections).join("\n");
    assert.equal(combined.includes("Zero runtime dependencies"), false);
    assert.equal(combined.includes("Keep check fast"), false);
  });
  it("surfaces invalid planMode settings and invalid principles/goals files to the user", async (t) => {
    const badSettings = setupPlan(t, { trusted: true, includeSetting: null });
    writeFileSync(path.join(badSettings.cwd, ".pi", "pi-extensions.json"), "{ invalid json");
    await badSettings.commands.get("plan").handler("Plan with bad settings", badSettings.ctx);
    await badSettings.runBeforeStart();
    assert.ok(
      badSettings.notes.some((n) => n.level === "error" && /invalid settings/i.test(n.text)),
      "surfaces invalid settings error",
    );

    const badFiles = setupPlan(t, { trusted: true, includeSetting: true });
    writeFileSync(path.join(badFiles.cwd, ".pi", "goals.json"), "{ invalid json");
    await badFiles.commands.get("plan").handler("Plan with bad goals", badFiles.ctx);
    await badFiles.runBeforeStart();
    assert.ok(
      badFiles.notes.some(
        (n) => n.level === "warning" && /cannot load principles\/goals/i.test(n.text),
      ),
      "surfaces invalid principles/goals file error",
    );
  });
});
