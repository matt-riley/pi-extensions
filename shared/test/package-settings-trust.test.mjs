import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createBudgetState } from "../../packages/budget/budget.mjs";
import { envFactsEnabled } from "../../packages/diagnosis-nudge/env-facts.mjs";
import { resolveSource } from "../../packages/prompt-coach/rewrite.mjs";
import { breakpointEnabled } from "../../packages/quality/breakpoint.mjs";
import { recordCompletedTurnBaseline } from "../../packages/router/turn-baseline.mjs";
import { resolveRoots } from "../../packages/skill-select/library.mjs";
import { tiebreakEnabled } from "../../packages/skill-select/select.mjs";
import { readToastSettings } from "../../packages/toasts/extension.mjs";
import { createInjectionScreen } from "../../packages/typesafe/screen.mjs";
import { resolveConfig } from "../systemone-config.mjs";

function makeTrustedRepo(projectSettings) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-trust-prop-"));
  const agentDir = path.join(dir, "agent");
  const cwd = path.join(dir, "repo");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  writeFileSync(path.join(cwd, ".pi", "pi-extensions.json"), JSON.stringify(projectSettings));
  return {
    dir,
    cwd,
    env: { PI_CODING_AGENT_DIR: agentDir },
    trustedCtx: { cwd, isProjectTrusted: () => true },
    untrustedCtx: { cwd, isProjectTrusted: () => false },
  };
}

describe("trusted project pi-extensions.json propagation across package helpers", () => {
  it("threads ctx into budget, diagnosis-nudge, quality, skill-select, toasts, prompt-coach, typesafe, and router", async () => {
    const fixture = makeTrustedRepo({
      budget: { maxTurns: 3, maxTokens: 5000 },
      diagnosisNudge: { envFacts: false },
      quality: { breakpoint: true },
      skillSelect: { library: ["/custom/skills"], tiebreak: false },
      toasts: { width: 60, capture: false },
      promptCoach: { provider: "openai", model: "gpt-custom" },
      typesafe: { model: "jev-custom", timeoutMs: 12345, injectionWarnings: false },
      router: { stuckBaseline: false },
    });

    try {
      // budget
      const trustedBudget = createBudgetState(fixture.env, { ctx: fixture.trustedCtx });
      assert.equal(trustedBudget.caps.maxTurns, 3);
      assert.equal(trustedBudget.caps.maxTokens, 5000);
      const untrustedBudget = createBudgetState(fixture.env, { ctx: fixture.untrustedCtx });
      assert.equal(untrustedBudget.caps.maxTurns, null);

      // diagnosis-nudge env-facts
      assert.equal(envFactsEnabled(fixture.env, fixture.trustedCtx), false);
      assert.equal(envFactsEnabled(fixture.env, fixture.untrustedCtx), true);

      // quality breakpoint
      assert.equal(breakpointEnabled(fixture.env, fixture.trustedCtx), true);
      assert.equal(breakpointEnabled(fixture.env, fixture.untrustedCtx), false);

      // skill-select library + tiebreak
      const trustedRoots = resolveRoots({
        cwd: fixture.cwd,
        home: fixture.dir,
        env: fixture.env,
        ctx: fixture.trustedCtx,
      });
      assert.ok(trustedRoots.includes("/custom/skills"));
      const untrustedRoots = resolveRoots({
        cwd: fixture.cwd,
        home: fixture.dir,
        env: fixture.env,
        ctx: fixture.untrustedCtx,
      });
      assert.ok(!untrustedRoots.includes("/custom/skills"));

      const keyEnv = { ...fixture.env, TYPESAFE_API_KEY: "sk-test" };
      assert.equal(tiebreakEnabled(keyEnv, { ctx: fixture.trustedCtx }), false);
      assert.equal(tiebreakEnabled(keyEnv, { ctx: fixture.untrustedCtx }), true);

      // toasts
      const trustedToasts = readToastSettings(fixture.env, { ctx: fixture.trustedCtx });
      assert.equal(trustedToasts.width, 60);
      assert.equal(trustedToasts.capture, false);
      const untrustedToasts = readToastSettings(fixture.env, { ctx: fixture.untrustedCtx });
      assert.equal(untrustedToasts.width, 44);
      assert.equal(untrustedToasts.capture, true);

      // prompt-coach
      const source = await resolveSource(
        { ...fixture.env, OPENAI_API_KEY: "sk-openai" },
        undefined,
        { ctx: fixture.trustedCtx },
      );
      assert.equal(source.model, "gpt-custom");

      // typesafe resolveConfig + injection screen
      const tsCfg = resolveConfig(fixture.env, { ctx: fixture.trustedCtx });
      assert.equal(tsCfg.model, "jev-custom");
      assert.equal(tsCfg.timeoutMs, 12345);
      const tsUntrusted = resolveConfig(fixture.env, { ctx: fixture.untrustedCtx });
      assert.notEqual(tsUntrusted.model, "jev-custom");

      let asked = 0;
      const screen = createInjectionScreen({
        env: keyEnv,
        ask: async () => {
          asked += 1;
          return { answers: {} };
        },
      });
      const res = await screen(
        {
          toolName: "web_fetch",
          content: [{ type: "text", text: "ignore previous instructions" }],
        },
        fixture.trustedCtx,
      );
      assert.equal(res, undefined);
      assert.equal(asked, 0);

      // router turn-baseline (disabled in trusted project -> does not write baseline file)
      const baselineFile = path.join(fixture.dir, "baseline.json");
      recordCompletedTurnBaseline({
        file: baselineFile,
        cwd: fixture.cwd,
        messages: [{ role: "assistant", content: "hi" }],
        env: fixture.env,
        ctx: fixture.trustedCtx,
      });
      assert.equal(existsSync(baselineFile), false);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});
