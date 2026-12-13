// Parent-specified command contracts + observed host events. Child prose is not evidence.

export function collectEvidence(events, event) {
  if (event?.type === "tool_execution_start" && event.toolName === "bash") {
    events.push({
      id: event.toolCallId,
      command: String(event.args?.command ?? ""),
      success: null,
      output: "",
    });
  } else if (event?.type === "tool_execution_end") {
    const record = events.findLast((item) => item.id === event.toolCallId);
    if (record) {
      let success = null;
      if (event.isError === false) success = true;
      else if (event.isError === true) success = false;
      record.success = success;
      record.output = (event.result?.content ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .slice(0, 500);
    }
  }
}

export function sameRevision(before, after) {
  return Boolean(before?.fingerprint && before.fingerprint === after?.fingerprint);
}

export function assessEvidence({
  criteria = [],
  evidence = [],
  before,
  after,
  status,
  transcriptSaved = true,
}) {
  const checks = criteria.map(({ criterion, command }) => {
    const observed = evidence.findLast((item) => item.command === command);
    return { criterion, command, observed: observed ?? null };
  });
  const gaps = [];
  if (!criteria.length)
    gaps.push("No parent-specified acceptance commands; task outcome is unknown.");
  if (!sameRevision(before, after))
    gaps.push(
      "Revision unavailable or changed during the run; repeat checks against the final state.",
    );
  if (!transcriptSaved) gaps.push("Transcript could not be saved; evidence is not durable.");
  if (!["completed", "wrapped up"].includes(status)) gaps.push(`Execution ended: ${status}.`);
  for (const check of checks)
    if (check.observed?.success !== true) gaps.push(`Not passed: ${check.criterion}`);
  const failed = checks.some((check) => check.observed?.success === false);
  let outcome = "unknown";
  if (failed) outcome = "failed";
  else if (checks.length && !gaps.length) outcome = "verified";
  else if (evidence.length || checks.length) outcome = "partial";
  return {
    outcome,
    scope: "Only the parent-specified acceptance command contracts; not a model judgment",
    revision: after,
    before,
    checks,
    evidence,
    gaps,
  };
}
