import { isUser, taskFeedback } from "../packages/quality/feedback.mjs";

// Follow the last recorded leaf, not chronological siblings from /tree.
function branchOf(lines, project) {
  const byId = new Map();
  let leaf;
  let cwd;
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === "session") cwd = entry.cwd;
    else if (entry?.id) {
      byId.set(entry.id, entry);
      if (entry.parentId === undefined) entry.parentId = leaf?.id;
      leaf = entry;
    }
  }
  if (project && !cwd?.includes(project)) return [];
  const branch = [];
  while (leaf && byId.delete(leaf.id)) {
    branch.push(leaf);
    leaf = byId.get(leaf.parentId);
  }
  return branch.toReversed();
}

function signals(entries, previous) {
  const saved = entries.find(
    (e) =>
      e.type === "custom" &&
      e.customType === "quality-feedback" &&
      e.data?.v === 1 &&
      e.data.task === entries[0].id,
  )?.data;
  const replay = saved ? new Set(Array.isArray(saved.missed) ? saved.missed : []) : null;
  const current = taskFeedback(entries, previous, false, replay);
  const data = saved ?? current?.data;
  const keys = new Set();
  if (!data) return keys;
  if (["check-passed", "check-failed", "no-check", "aborted"].includes(data.gate))
    keys.add(`gate:${data.gate}`);
  if (["verification", "preference", "review"].includes(data.correction))
    keys.add(`correction:${data.correction}`);
  for (const check of current?.checks ?? []) {
    if (saved) keys.add(`${check.kind}:${check.recognized ? "now-recognized" : "still-missed"}`);
    else if (!check.recognized) keys.add(`${check.kind}:possible-miss`);
  }
  return keys;
}

function suggestion(key) {
  if (key === "correction:preference")
    return "Confirm a scoped preference; do not enforce it in code.";
  if (key === "correction:review") return "Review the correction before choosing prevention.";
  if (key.startsWith("gate:")) return "Compare outcomes over time; a command exit is not coverage.";
  return "Confirm intent, then add a native check or parser regression test.";
}

export function countFeedback(report, lines, project, cutoff) {
  const branch = branchOf(lines, project);
  let previous;
  for (let i = 0; i < branch.length; i++) {
    const user = branch[i];
    if (!isUser(user)) continue;
    const start = i;
    while (i + 1 < branch.length && !isUser(branch[i + 1])) i++;
    const date = new Date(user.timestamp ?? user.message.timestamp);
    if (Number.isFinite(date.getTime()) && (cutoff === null || date >= cutoff)) {
      for (const key of signals(branch.slice(start, i + 1), previous)) {
        const counts = (report.months[date.toISOString().slice(0, 7)] ??= {});
        counts[key] = (counts[key] ?? 0) + 1;
        report.suggestions[key] = suggestion(key);
      }
    }
    previous = user.id;
  }
}
