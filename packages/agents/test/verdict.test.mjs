import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { computeVerdict } from "../verdict.mjs";

const principles = [
  { id: "P1", text: "Zero runtime deps", hardInvariant: true },
  { id: "P2", text: "Keep commands concise", hardInvariant: false },
];

const goals = [
  {
    id: "G1",
    subsystem: "check",
    goal: "Check stays fast",
    priority: 1,
    measure: { command: "node bench/check.mjs", direction: "lower", bar: 60, unit: "s" },
    verification: "npm run check",
  },
  {
    id: "G2",
    subsystem: "bundle",
    goal: "Small footprint",
    priority: 2,
    measure: { command: "node bench/size.mjs", direction: "lower", bar: 500, unit: "kb" },
    verification: "npm run check",
  },
];

function baseInput() {
  return {
    trusted: true,
    principlesResult: { ok: true, principles, errors: [] },
    goalsResult: { ok: true, goals, errors: [] },
    principleChecks: [
      { id: "P1", status: "supports" },
      { id: "P2", status: "not-relevant" },
    ],
    goalChecks: [
      { id: "G1", status: "supports" },
      { id: "G2", status: "not-relevant" },
    ],
    experiment: { ran: true, gatePassed: true },
    measurements: [{ goalId: "G1", valid: true, baseline: [50, 52, 51], candidate: [40, 41, 42] }],
  };
}

describe("computeVerdict", () => {
  it("returns proceed only when trusted, valid, experiment ran, gate passed, and no conflicts", () => {
    const res = computeVerdict(baseInput());
    assert.equal(res.verdict, "proceed");
  });

  it("returns dont-proceed when a hard invariant is broken", () => {
    const input = baseInput();
    input.principleChecks[0] = { id: "P1", status: "conflicts", reason: "Adds runtime dependency" };
    const res = computeVerdict(input);
    assert.equal(res.verdict, "dont-proceed");
    assert.ok(res.reasons.some((r) => /P1/.test(r)));
  });

  it("returns dont-proceed when a higher-priority goal regresses beyond its measured spread", () => {
    const input = baseInput();
    input.measurements = [
      { goalId: "G1", valid: true, baseline: [40, 41, 42], candidate: [55, 56, 57] },
      { goalId: "G2", valid: true, baseline: [400, 410, 420], candidate: [300, 305, 310] },
    ];
    const res = computeVerdict(input);
    assert.equal(res.verdict, "dont-proceed");
    assert.ok(res.reasons.some((r) => /G1/.test(r)));
  });

  it("returns cant-tell when files are untrusted, missing, or invalid", () => {
    const untrusted = baseInput();
    untrusted.trusted = false;
    assert.equal(computeVerdict(untrusted).verdict, "cant-tell");

    const badPrinciples = baseInput();
    badPrinciples.principlesResult = { ok: false, principles: [], errors: ["missing"] };
    assert.equal(computeVerdict(badPrinciples).verdict, "cant-tell");
  });

  it("returns cant-tell when experiment did not run, gate failed, ranges overlap, or sample invalid", () => {
    const notRun = baseInput();
    notRun.experiment.ran = false;
    assert.equal(computeVerdict(notRun).verdict, "cant-tell");

    const gateFailed = baseInput();
    gateFailed.experiment.gatePassed = false;
    assert.equal(computeVerdict(gateFailed).verdict, "cant-tell");

    const overlap = baseInput();
    overlap.measurements = [
      { goalId: "G1", valid: true, baseline: [40, 45, 50], candidate: [48, 52, 55] },
    ];
    assert.equal(computeVerdict(overlap).verdict, "cant-tell");

    const invalidSample = baseInput();
    invalidSample.measurements = [
      { goalId: "G1", valid: false, baseline: [], candidate: [], reason: "cached work" },
    ];
    assert.equal(computeVerdict(invalidSample).verdict, "cant-tell");

    const badJob = baseInput();
    badJob.experiment.jobEvidence = { accepted: false, reason: "job was interacted with" };
    assert.equal(computeVerdict(badJob).verdict, "cant-tell");

    const softConflict = baseInput();
    softConflict.principleChecks[1] = { id: "P2", status: "conflicts", reason: "verbose" };
    assert.equal(computeVerdict(softConflict).verdict, "cant-tell");
  });
});
