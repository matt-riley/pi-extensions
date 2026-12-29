// verdict.mjs — fail-closed verdict computation for /empirical-research.
//
// Computes "proceed" | "dont-proceed" | "cant-tell" strictly from recorded
// structured evidence, never from free-form model prose.

import { rangesOverlap, summarize } from "../../shared/measure.mjs";

const VALID_CHECK_STATUSES = new Set(["supports", "conflicts", "not-relevant"]);

function toSummary(samplesOrSummary) {
  if (Array.isArray(samplesOrSummary)) {
    if (samplesOrSummary.length < 2) return null;
    try {
      return summarize(samplesOrSummary);
    } catch {
      return null;
    }
  }
  if (
    samplesOrSummary &&
    typeof samplesOrSummary === "object" &&
    typeof samplesOrSummary.min === "number" &&
    typeof samplesOrSummary.max === "number" &&
    Number.isFinite(samplesOrSummary.min) &&
    Number.isFinite(samplesOrSummary.max) &&
    samplesOrSummary.min <= samplesOrSummary.max &&
    (samplesOrSummary.count === undefined || samplesOrSummary.count >= 2)
  ) {
    return samplesOrSummary;
  }
  return null;
}

function compareSpreads(baseline, candidate, direction) {
  if (rangesOverlap(baseline, candidate)) return "overlap";
  if (direction === "lower") {
    return candidate.max < baseline.min ? "improved" : "regressed";
  }
  return candidate.min > baseline.max ? "improved" : "regressed";
}

/**
 * Compute the /empirical-research verdict from recorded evidence.
 *
 * Rules (fail-closed):
 * 1. Untrusted project or missing/invalid principles or goals -> "cant-tell".
 * 2. Hard invariant principle conflicted, OR a higher-or-equal priority goal
 *    regressed beyond its measured spread -> "dont-proceed".
 * 3. Experiment not run, gate failed, rejected job evidence, invalid/empty/
 *    overlapping measurement, incomplete checks, or non-hard conflict -> "cant-tell".
 * 4. Otherwise -> "proceed".
 */
export function computeVerdict(input = {}) {
  const {
    trusted = false,
    principlesResult,
    goalsResult,
    principleChecks = [],
    goalChecks = [],
    experiment = {},
    measurements = [],
  } = input;

  if (!trusted) {
    return {
      verdict: "cant-tell",
      reasons: ["Project is not trusted; refusing to evaluate project principles or goals."],
    };
  }
  if (!principlesResult?.ok) {
    return {
      verdict: "cant-tell",
      reasons: ["Principles file is missing or invalid.", ...(principlesResult?.errors ?? [])],
    };
  }
  if (!goalsResult?.ok) {
    return {
      verdict: "cant-tell",
      reasons: ["Goals file is missing or invalid.", ...(goalsResult?.errors ?? [])],
    };
  }

  const principles = principlesResult.principles ?? [];
  const goals = goalsResult.goals ?? [];
  const goalById = new Map(goals.map((g) => [g.id, g]));

  const principleCheckMap = new Map();
  for (const check of principleChecks) {
    if (check?.id && VALID_CHECK_STATUSES.has(check.status)) {
      principleCheckMap.set(check.id, check);
    }
  }
  const goalCheckMap = new Map();
  for (const check of goalChecks) {
    if (check?.id && VALID_CHECK_STATUSES.has(check.status)) {
      goalCheckMap.set(check.id, check);
    }
  }

  // 1. Check hard invariants first (don't proceed).
  const hardViolations = [];
  for (const p of principles) {
    const check = principleCheckMap.get(p.id);
    if (p.hardInvariant && check?.status === "conflicts") {
      hardViolations.push(
        `Hard invariant ${p.id} broken${check.reason ? `: ${check.reason}` : ""}`,
      );
    }
  }

  // 2. Analyze measurements against priority order and spread.
  const measurementProblems = [];
  const improved = [];
  const regressed = [];

  for (const m of measurements) {
    const goal = goalById.get(m?.goalId);
    if (!goal) {
      measurementProblems.push(`Measurement references unknown goal "${m?.goalId ?? ""}"`);
      continue;
    }
    if (!m.valid) {
      measurementProblems.push(
        `Measurement for ${goal.id} is invalid${m.reason ? `: ${m.reason}` : ""}`,
      );
      continue;
    }
    const base = toSummary(m.baseline);
    const cand = toSummary(m.candidate);
    if (!base || !cand) {
      measurementProblems.push(
        `Measurement for ${goal.id} needs at least 2 finite samples for baseline and candidate.`,
      );
      continue;
    }
    const outcome = compareSpreads(base, cand, goal.measure.direction);
    if (outcome === "overlap") {
      measurementProblems.push(
        `Measurement for ${goal.id} overlaps (${base.min}..${base.max} vs ${cand.min}..${cand.max}).`,
      );
    } else if (outcome === "improved") {
      improved.push(goal);
    } else {
      regressed.push(goal);
    }
  }

  const bestImprovedPriority =
    improved.length > 0 ? Math.min(...improved.map((g) => g.priority)) : Number.POSITIVE_INFINITY;
  const higherPriorityRegressions = regressed.filter((g) => g.priority <= bestImprovedPriority);

  if (hardViolations.length > 0 || higherPriorityRegressions.length > 0) {
    const reasons = [
      ...hardViolations,
      ...higherPriorityRegressions.map(
        (g) =>
          `Higher-priority goal ${g.id} (priority ${g.priority}) regressed beyond measured spread.`,
      ),
    ];
    return { verdict: "dont-proceed", reasons };
  }

  // 3. Fail closed to "cant-tell" on any missing, failed, or indeterminate evidence.
  const cantTellReasons = [...measurementProblems];

  if (!experiment?.ran) {
    cantTellReasons.push(
      experiment?.reason
        ? `Experiment did not run: ${experiment.reason}`
        : "Experiment did not run.",
    );
  }
  if (experiment?.jobEvidence && !experiment.jobEvidence.accepted) {
    cantTellReasons.push(
      experiment.jobEvidence.reason || "Background job evidence was not accepted.",
    );
  }
  if (experiment?.ran && !experiment?.gatePassed) {
    cantTellReasons.push("Verification gate did not pass.");
  }

  for (const p of principles) {
    const check = principleCheckMap.get(p.id);
    if (!check) {
      cantTellReasons.push(`Principle ${p.id} was not checked.`);
    } else if (check.status === "conflicts") {
      cantTellReasons.push(
        `Principle ${p.id} conflicts with the ask${check.reason ? `: ${check.reason}` : ""}`,
      );
    }
  }

  for (const g of goals) {
    const check = goalCheckMap.get(g.id);
    if (!check) {
      cantTellReasons.push(`Goal ${g.id} was not checked.`);
    } else if (check.status === "conflicts") {
      cantTellReasons.push(
        `Goal ${g.id} conflicts with the ask${check.reason ? `: ${check.reason}` : ""}`,
      );
    }
  }

  if (cantTellReasons.length > 0) {
    return { verdict: "cant-tell", reasons: cantTellReasons };
  }

  return {
    verdict: "proceed",
    reasons: ["Experiment ran, verification gate passed, and no principle or goal conflicts."],
  };
}
