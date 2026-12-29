import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { evaluateJobEvidence, measureGoalOnce, measureGoals } from "../measure-goals.mjs";

const lowerGoal = {
  id: "G1",
  subsystem: "check",
  goal: "Check stays fast",
  priority: 1,
  measure: {
    command: "node -e 'console.log(JSON.stringify({completed:1,cached:0,value:42}))'",
    direction: "lower",
    bar: 60,
    unit: "s",
  },
  verification: "npm run check",
};

const higherGoal = {
  id: "G2",
  subsystem: "coverage",
  goal: "Coverage stays high",
  priority: 2,
  measure: { command: "echo ok", direction: "higher", bar: 80, unit: "%" },
  verification: "npm test",
};

describe("measureGoalOnce", () => {
  it("evaluates uncached JSON counter output against the bar", async () => {
    const passLower = await measureGoalOnce(lowerGoal, {
      cwd: process.cwd(),
      runCommand: async () => ({
        exitCode: 0,
        stdout: '{"completed":1,"cached":0,"value":42}\n',
        stderr: "",
      }),
    });
    assert.equal(passLower.status, "pass");
    assert.equal(passLower.value, 42);

    const failHigher = await measureGoalOnce(higherGoal, {
      cwd: process.cwd(),
      runCommand: async () => ({
        exitCode: 0,
        stdout: '{"completed":1,"cached":0,"value":75}\n',
        stderr: "",
      }),
    });
    assert.equal(failHigher.status, "fail");
    assert.equal(failHigher.value, 75);
  });

  it("fails closed to cant-tell on cached work, bad JSON, missing value, or command failure", async () => {
    const cached = await measureGoalOnce(lowerGoal, {
      cwd: process.cwd(),
      runCommand: async () => ({
        exitCode: 0,
        stdout: '{"completed":1,"cached":1,"value":10}\n',
        stderr: "",
      }),
    });
    assert.equal(cached.status, "cant-tell");
    assert.match(cached.reason, /cached/i);

    const noVal = await measureGoalOnce(lowerGoal, {
      cwd: process.cwd(),
      runCommand: async () => ({ exitCode: 0, stdout: '{"completed":1,"cached":0}\n', stderr: "" }),
    });
    assert.equal(noVal.status, "cant-tell");
    assert.match(noVal.reason, /value/i);

    const badExit = await measureGoalOnce(lowerGoal, {
      cwd: process.cwd(),
      runCommand: async () => ({ exitCode: 1, stdout: "", stderr: "boom" }),
    });
    assert.equal(badExit.status, "cant-tell");
    assert.match(badExit.reason, /exit|boom/i);
  });

  it("runs all goals once in priority order via measureGoals", async () => {
    const results = await measureGoals([lowerGoal, higherGoal], {
      cwd: process.cwd(),
      runCommand: async (cmd) =>
        cmd.includes("bench") || cmd.includes("node")
          ? { exitCode: 0, stdout: '{"completed":1,"cached":0,"value":30}\n', stderr: "" }
          : { exitCode: 0, stdout: '{"completed":1,"cached":0,"value":90}\n', stderr: "" },
    });
    assert.equal(results.length, 2);
    assert.equal(results[0].status, "pass");
    assert.equal(results[1].status, "pass");
  });
});

describe("evaluateJobEvidence", () => {
  it("accepts only completed untouched background jobs matching cwd and revision", () => {
    const rev = { head: "abc1234", fingerprint: "fp1" };
    const goodEvent = {
      toolName: "terminal_read",
      details: {
        job: {
          version: 1,
          command: "npm run check",
          cwd: "/tmp/proj",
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
    };
    assert.equal(evaluateJobEvidence(goodEvent, "/tmp/proj", rev).accepted, true);

    const interactedEvent = structuredClone(goodEvent);
    interactedEvent.details.job.interacted = true;
    assert.equal(evaluateJobEvidence(interactedEvent, "/tmp/proj", rev).accepted, false);

    const driftedEvent = structuredClone(goodEvent);
    driftedEvent.details.job.after = { head: "abc1234", fingerprint: "fp2" };
    assert.equal(evaluateJobEvidence(driftedEvent, "/tmp/proj", rev).accepted, false);
  });
});
