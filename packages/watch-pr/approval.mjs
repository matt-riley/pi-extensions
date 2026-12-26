// approval.mjs — what the user allows the agent to do on one PR without asking.
//
// Only the user's own command or their own typed sentence gives approval, and both
// are matched here in code: no model decides whether something counted as a yes, and
// no tool can grant it. Two separate approvals, both off until given:
//   fix    fix what the notices report, then commit, push, reply and resolve
//   merge  merge the PR when it is ready

import { PR_URL } from "./watcher.mjs";

export const USAGE =
  "Usage: /pr-auto [PR number or URL] [fix] [merge], or /pr-auto [PR] off. With no words it shows what is approved.";

const PR_NUMBER = /^#?(\d+)$/;

/** `/pr-auto` arguments. `show` when nothing is being changed, `error` when a word is unknown. */
export function parseApproval(args) {
  const parsed = { target: null, fix: false, merge: false, off: false, show: false };
  for (const word of String(args ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)) {
    const target = PR_NUMBER.exec(word)?.[1] ?? (PR_URL.test(word) ? word : null);
    if (target && !parsed.target) parsed.target = target;
    else if (["fix", "merge", "off"].includes(word.toLowerCase()))
      parsed[word.toLowerCase()] = true;
    else return { error: USAGE };
  }
  if (parsed.off && (parsed.fix || parsed.merge)) return { error: USAGE };
  parsed.show = !parsed.off && !parsed.fix && !parsed.merge;
  return parsed;
}

const PR = String.raw`(?:it|this|(?:the |this |my )?(?:pr|pull request)(?: #?(\d+))?|#(\d+))`;
const MERGE_WHEN_GREEN = new RegExp(
  String.raw`^(?:auto-?)?merge(?: ${PR})? (?:when|once|as soon as) ` +
    String.raw`(?:(?:the )?(?:ci|checks|tests|build)|it|everything)(?:'s| is| are| has| have| goes| turns)?(?: all)? ` +
    String.raw`(?:green|pass|passes|passed|passing|ready)$`,
);
const AUTO_FIX = new RegExp(String.raw`^(?:turn on|enable) auto-?fix(?: (?:for|on) ${PR})?$`);

/**
 * The approval a typed message gives, or null. The whole message has to be the
 * request: "merge when CI is green please" counts, the same words inside a longer
 * message or a question go to the agent as usual.
 */
export function typedApproval(text) {
  const said = String(text ?? "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!]+$/, "")
    .replace(/^(?:(?:ok|okay|yes|yeah|yep),? )?(?:please )?/, "")
    .replace(/,? please$/, "");
  const merge = MERGE_WHEN_GREEN.exec(said);
  const found = merge ?? AUTO_FIX.exec(said);
  if (!found) return null;
  return { target: found[1] ?? found[2] ?? null, fix: !merge, merge: Boolean(merge) };
}

/** What an approval covers, for the notice that confirms it. */
export function describeApproval(number, { fix, merge }) {
  const may = [
    fix && "fix what comes up, commit, push, reply and resolve threads",
    merge && "merge it when it is ready",
  ].filter(Boolean);
  return may.length
    ? `PR #${number}: the agent may ${may.join(", and ")} without asking. /pr-auto off takes this back.`
    : `PR #${number}: the agent asks before it commits, pushes, replies, resolves or merges.`;
}
