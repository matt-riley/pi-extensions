const FAILED_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);
const FAILED_STATES = new Set(["FAILURE", "ERROR"]);
const PENDING_STATUSES = new Set(["QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "PENDING"]);

/** One rollup entry as {name, outcome}: a CheckRun and a commit status disagree on field names. */
export function checkOutcome(check) {
  const name = check?.name ?? check?.context ?? "(unnamed)";
  if (check?.__typename === "StatusContext" || check?.state !== undefined) {
    if (FAILED_STATES.has(check.state)) return { name, outcome: "failed" };
    if (check.state === "SUCCESS") return { name, outcome: "passed" };
    return { name, outcome: check.state === "PENDING" ? "pending" : "unknown" };
  }
  if (check?.status !== "COMPLETED")
    return { name, outcome: PENDING_STATUSES.has(check?.status) ? "pending" : "unknown" };
  if (FAILED_CONCLUSIONS.has(check.conclusion)) return { name, outcome: "failed" };
  if (check.conclusion === "SUCCESS") return { name, outcome: "passed" };
  if (check.conclusion === "SKIPPED" || check.conclusion === "NEUTRAL")
    return { name, outcome: check.conclusion.toLowerCase() };
  return { name, outcome: "unknown" };
}

// Read the check outcomes, not merge readiness or the local verifier verdict.
export function ciEvidence(pr) {
  const checks = Array.isArray(pr?.statusCheckRollup) ? pr.statusCheckRollup.map(checkOutcome) : [];
  let status = "unknown";
  if (checks.some((check) => check.outcome === "failed")) status = "failed";
  else if (checks.length && checks.every((check) => check.outcome === "passed")) status = "passed";
  return { headRefOid: pr?.headRefOid, status };
}
