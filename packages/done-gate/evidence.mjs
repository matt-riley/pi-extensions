// evidence.mjs — does the log back up a "tests passed" claim?
//
// The gate records each check it sees (command, kind, status, the tail of its
// log). A closing message that says the tests passed is read against those
// records with plain code: no model, no key. A claim with no run behind it, a
// run that failed, a log that reports failures or no tests, and a test count
// the log never shows are all findings.

import { messageText } from "../../shared/message-text.mjs";

const LOG_CHARS = 4000;

/** The text of a tool result's content, as its last 4,000 characters. */
export function logText(content) {
  const text = messageText(content, "\n");
  return text.length > LOG_CHARS ? text.slice(text.length - LOG_CHARS) : text;
}

const SUBJECT = /\b(?:tests?|specs?|suite|checks?)\b/i;
const PASSED = /\b(?:pass(?:es|ed|ing)?|green)\b/i;
// A sentence that names a gap or a failure is not the plain claim this checks.
const HEDGED = /\b(?:not|never|no|without|unable|except|but|fail\w*)\b|n't/i;

/** True when a sentence of `claim` plainly says that tests or checks passed. */
export function claimsTestsPassed(claim) {
  return String(claim ?? "")
    .split(/[.!?\n]+/)
    .some((sentence) => SUBJECT.test(sentence) && PASSED.test(sentence) && !HEDGED.test(sentence));
}

// Runner summary lines only. A test's own name can say "3 failures" or "2 failed attempts",
// so a count is read only from a line that starts like a summary.
const FAILURE_SUMMARIES = [
  /^(?:#|ℹ)\s*fail (\d+)/gm, // node --test, TAP
  /^\s*(?:Tests?|Test Files|Test Suites)\b[: ]+.*\b(\d+) failed\b/gim, // jest, vitest
  /^[=\s-]*(?:.*,\s*)?(\d+) (?:failed|errors?)\b.*\bin [\d.]+s/gm, // pytest
  /^\s*(\d+) failing\b/gm, // mocha
];

function logReportsFailures(log) {
  return (
    FAILURE_SUMMARIES.some((pattern) =>
      [...log.matchAll(pattern)].some((match) => Number(match[1]) > 0),
    ) ||
    /^test result: FAILED\b/m.test(log) ||
    /^\s*--- FAIL\b/m.test(log) ||
    /^\s*(?:FAIL|FAILED)\b/m.test(log)
  );
}

const NO_TESTS = [
  /^(?:#|ℹ)\s*tests 0\b/m,
  /\bRan 0 tests\b/i,
  /\bcollected 0 items\b/i,
  /\bno tests? (?:found|ran|to run)\b/i,
  /\b0 (?:passed|passing)\b/i,
];

// Any section of the log with tests passing means tests ran: a runner can end on an empty
// section (cargo's Doc-tests) after a full one.
const TEST_COUNTS = [
  /^(?:#|ℹ)\s*pass (\d+)\b/gm,
  /^(?:#|ℹ)\s*tests (\d+)\b/gm,
  /^Ran (\d+) tests?\b/gm,
  /^\s*Tests[: ]+.*?\b(\d+) passed\b/gim, // Jest, Vitest (not suites or files)
  /^test result: ok\. (\d+) passed\b/gm, // cargo
  /^[= \t]*(?:\d+ \w+, )*(\d+) (?:passed|passing)\b/gm, // pytest, mocha
  /^\s*Executed (\d+) tests?, with 0 failures\b/gm, // XCTest
  /\bTest run with (\d+) tests?\b.* passed\b/gm, // Swift Testing
  /\b(\d+)\/\1 tests passed\b/gm, // zig build
];

/** Every count a runner printed, and each runner's total across its suites. */
function testCounts(log) {
  const counts = new Set();
  const text = ungroupCounts(log);
  for (const pattern of TEST_COUNTS) {
    const found = [...text.matchAll(pattern)].map((match) => Number(match[1]));
    for (const count of found) counts.add(String(count));
    // cargo prints a line per test binary, so "58 tests passed" may be 33 + 0 + 25.
    if (found.length > 1) counts.add(String(found.reduce((sum, count) => sum + count, 0)));
  }
  return counts;
}

// A sentence about what the work added or touched gives a count of those, not of the run.
const AUTHORING =
  /\b(?:add(?:ed|ing)?|new|wr[io]te|writing|written|updat\w*|fix(?:ed|ing)?|touch\w*|chang\w*|creat\w*|remov\w*|renam\w*|modif\w*|edit\w*)\b/i;
const TOTALS = [
  /\ball\s+(\d+)\s+(?:(?:unit|integration|e2e)\s+)?(?:tests?|specs?)\b/i,
  /\b\d+\s*(?:\/|of|out of)\s*(\d+)\s+(?:(?:unit|integration|e2e)\s+)?(?:tests?|specs?)\b/i,
  /\b(\d+)\s+(?:(?:unit|integration|e2e)\s+)?(?:tests?|specs?)\s+(?:all\s+)?pass(?:ed|es|ing)?\b/i,
];

const ungroupCounts = (text) => text.replace(/(\d),(?=\d{3}\b)/g, "$1");

/** The run total a claim states ("all 40 tests pass", "40/40"), or null when it gives none. */
function claimedTotal(claim) {
  const text = ungroupCounts(String(claim ?? ""));
  for (const sentence of text.split(/[.!?;\n]+/)) {
    if (AUTHORING.test(sentence)) continue;
    for (const pattern of TOTALS) {
      const found = pattern.exec(sentence);
      if (found) return found[1];
    }
  }
  return null;
}

/**
 * Why the recorded runs do not back a "tests passed" claim, or null when they
 * do (or when the claim is not one). `runs` are in order, oldest first;
 * `edited` is whether this input changed code.
 */
export function testClaimGap({
  claim,
  runs = [],
  edited = false,
  remoteVerificationSeen = false,
} = {}) {
  // A rollup backs CI checks, not tests or other claims in the same message.
  const local = remoteVerificationSeen
    ? String(claim ?? "")
        .replace(/\[\[Passed on CI\]\][ \t]+(?:\d+(?:\/\d+)?[ \t]+)?checks?\b/gi, "Passed")
        .replace(/\b(?:CI|PR(?: #?\d+)?|GitHub Actions) checks?\b/gi, "")
    : claim;
  if (!claimsTestsPassed(local)) return null;
  const run = runs.findLast((item) => item.kind === "behavior");
  if (!run) {
    if (runs.length > 0)
      return "only compile or lint checks were recorded, and none that runs the code";
    return edited ? "no check was recorded after your edits" : null;
  }
  if (run.status === "failed") return `\`${run.command}\` failed`;
  if (run.status !== "passed") return `\`${run.command}\` has no clean result on the final tree`;
  const log = String(run.log ?? "");
  if (!log.trim()) return null;
  if (logReportsFailures(log)) return `the log of \`${run.command}\` reports failures`;
  const counts = testCounts(log);
  const ran = [...counts].some((count) => Number(count) > 0) || /^ok\s/m.test(log);
  if (!ran && NO_TESTS.some((pattern) => pattern.test(log))) {
    return `the log of \`${run.command}\` shows no tests ran`;
  }
  const claimed = claimedTotal(claim);
  if (claimed && !counts.has(claimed)) {
    return `your message says ${claimed} tests, the log of \`${run.command}\` does not show ${claimed}`;
  }
  return null;
}

/** The sentence the nudge gains for a gap `testClaimGap` found. */
export function claimGapLine(gap) {
  return (
    `Your closing message says the tests passed, but ${gap}. ` +
    "Say what was actually run and what it showed, or correct the claim."
  );
}
