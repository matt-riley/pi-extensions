// settle.mjs — what the automatic change check says when an edit run finishes.
//
// `change_health` was there to call and nothing called it. Now the same pass runs
// by itself before a run that edited code settles. It is silent unless it finds
// something, never repeats a finding in a session, and only reports files the
// agent edited: a shortcut that was already in the tree is not this run's news.

import { isTestFile } from "./imports.mjs";

const SHOWN = 6;

export function createSettleState() {
  return { root: null, base: null, spoke: false, edited: new Set(), reported: new Set() };
}

/**
 * The findings worth another turn. Callers and affected tests are context, not
 * problems, so they stay in `/preflight`. A symbol no test names counts only when
 * other files call it, and only in a repository that has tests to name it.
 */
export function settleFindings(result, state, { hasTests, alreadySaid = "" }) {
  const findings = [];
  const add = (key, file, text) => {
    if (state.edited.has(file) && !state.reported.has(key)) findings.push({ key, text });
  };
  // Whole `path:line` words, so `a.js:1` is not taken for `a.js:12`.
  const listed = new Set(alreadySaid.split(/[\s,`]+/).map((word) => word.replace(/\.$/, "")));
  for (const { file, line, snippet } of result.debugMarkers)
    if (!listed.has(`${file}:${line}`))
      add(`debug:${file}:${snippet}`, file, `${file}:${line} leftover debug marker`);
  for (const { file, line, kind, snippet } of result.loweredBar)
    add(`bar:${file}:${kind}:${snippet}`, file, `${file}:${line} ${kind}`);
  if (hasTests)
    for (const { name, file, outside, untested } of result.blast.symbols)
      if (untested && outside.length > 0 && !isTestFile(file))
        add(
          `untested:${file}:${name}`,
          file,
          `${file} \`${name}\` is used by ${outside.length} other file(s) (${outside.slice(0, 2).join(", ")}) and no test mentions it`,
        );
  return findings;
}

/** The message for the model. Marks what it reports, so each finding is raised once. */
export function settleMessage(findings, state) {
  for (const { key } of findings) state.reported.add(key);
  const lines = findings.slice(0, SHOWN).map(({ text }) => `- ${text}`);
  if (findings.length > SHOWN)
    lines.push(`- ${findings.length - SHOWN} more: call change_health for the full list`);
  return [
    "Change check on the files you edited:",
    ...lines,
    "Fix what is a real gap, or say in one line why it is fine. Then close with your explanation of the work, not a report about this check.",
  ].join("\n");
}
