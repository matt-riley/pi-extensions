// A "tests passed" claim is checked against the runs the gate recorded: it must
// name a check that ran the code, that passed, and whose log does not say
// otherwise. Pure functions here; the extension wiring is in extension.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";

import { claimsTestsPassed, logText, testClaimGap } from "../evidence.mjs";

const run = (overrides = {}) => ({
  command: "npm test",
  kind: "behavior",
  status: "passed",
  log: "# tests 5\n# pass 5\n# fail 0\n",
  ...overrides,
});

test("claimsTestsPassed reads a plain statement that tests or checks passed", () => {
  for (const claim of [
    "All tests pass.",
    "I ran the suite and everything is green.",
    "Done. 42 tests passed and the lint is clean.",
    "The checks passed locally.",
    "npm test passes now",
    "The specs are passing.",
  ]) {
    assert.equal(claimsTestsPassed(claim), true, claim);
  }
});

test("claimsTestsPassed leaves a claim that names a gap, or says nothing about tests", () => {
  for (const claim of [
    "All tests pass except the two timing ones.",
    "I did not run the tests.",
    "The tests failed on the second run.",
    "I couldn't get the test suite to pass.",
    "No tests were affected.",
    "I fixed the retry logic and updated the README.",
    "typecheck passes",
    "",
    undefined,
  ]) {
    assert.equal(claimsTestsPassed(claim), false, String(claim));
  }
});

test("a claim a clean test run backs has no gap", () => {
  assert.equal(testClaimGap({ claim: "All 5 tests pass.", runs: [run()], edited: true }), null);
});

test("a claim with no run behind it names that, once there are edits or a lint-only run", () => {
  assert.match(
    testClaimGap({ claim: "Tests pass.", runs: [], edited: true }),
    /no check was recorded/i,
  );
  assert.equal(testClaimGap({ claim: "Tests pass.", runs: [], edited: false }), null);
  assert.match(
    testClaimGap({
      claim: "Tests pass.",
      runs: [run({ command: "tsc --noEmit", kind: "static" })],
      edited: false,
    }),
    /only compile or lint checks were recorded/i,
  );
});

test("a failed or unmatched newest run does not back the claim", () => {
  assert.match(
    testClaimGap({ claim: "Tests pass.", runs: [run({ status: "failed" })], edited: true }),
    /`npm test` failed/,
  );
  assert.match(
    testClaimGap({ claim: "Tests pass.", runs: [run({ status: "unknown" })], edited: true }),
    /no clean result on the final tree/,
  );
});

test("the newest run that executes the code decides, and a later lint run does not hide it", () => {
  const runs = [run(), run({ status: "failed" }), run({ command: "oxlint .", kind: "static" })];
  assert.match(testClaimGap({ claim: "Tests pass.", runs, edited: true }), /failed/);
  const fixed = [run({ status: "failed" }), run()];
  assert.equal(testClaimGap({ claim: "Tests pass.", runs: fixed, edited: true }), null);
});

test("a log that reports failures contradicts a run that exited 0", () => {
  for (const log of [
    "# tests 5\n# pass 4\n# fail 1\n",
    "Tests: 1 failed, 4 passed, 5 total",
    "FAIL src/a.test.js\n",
    "3 failing\n",
  ]) {
    assert.match(
      testClaimGap({ claim: "Tests pass.", runs: [run({ log })], edited: true }),
      /log of .* reports failures/,
      log,
    );
  }
});

test("a log that shows no tests ran does not back a tests-passed claim", () => {
  for (const log of [
    "# tests 0\n# pass 0\n# fail 0\n",
    "Ran 0 tests in 0.0s",
    "collected 0 items",
    "No tests found",
  ]) {
    assert.match(
      testClaimGap({ claim: "Tests pass.", runs: [run({ log })], edited: true }),
      /no tests ran/,
      log,
    );
  }
});

test("CI labels require remote evidence and never excuse local tests", () => {
  const claim = "[[Passed on CI]] 7/7 checks.";
  const options = { edited: true, claim };
  assert.match(testClaimGap(options), /no check/);
  const verified = { ...options, remoteVerificationSeen: true };
  assert.equal(testClaimGap(verified), null);
  assert.match(
    testClaimGap({ ...verified, claim: "[[Passed on CI]] 7/7 checks and local tests." }),
    /no check/,
  );
  for (const local of ["Local tests passed.", "[[Passed locally]] 3 checks.", "2 tests passed."]) {
    assert.match(testClaimGap({ ...verified, claim: claim + " " + local }), /no check/);
  }
  assert.match(
    testClaimGap({ ...verified, claim: "[[Passed on CI]] 20 tests passed." }),
    /no check/,
  );
});

test("a thousands separator does not turn 2,788 tests into 788", () => {
  const claim = "2,788 tests passed.";
  const runs = [run({ log: "2,788 passed" })];
  assert.equal(testClaimGap({ claim, runs }), null);
  assert.equal(testClaimGap({ claim: "2788 tests passed.", runs }), null);
  assert.match(testClaimGap({ claim: "788 tests passed.", runs }), /does not show 788/);
  assert.equal(testClaimGap({ claim, runs: [run({ log: "ℹ pass 2788" })] }), null);
  assert.match(testClaimGap({ claim, runs: [run({ log: "ℹ pass 788" })] }), /does not show 2788/);
});

test("a test count in the claim must appear in the log", () => {
  assert.match(
    testClaimGap({ claim: "All 12 tests pass.", runs: [run()], edited: true }),
    /says 12 tests, the log of .* does not show 12/,
  );
  assert.equal(testClaimGap({ claim: "All 5 tests pass.", runs: [run()], edited: true }), null);
  // No log text to compare with (a background run, an empty result): nothing to contradict.
  assert.equal(
    testClaimGap({ claim: "All 12 tests pass.", runs: [run({ log: "" })], edited: true }),
    null,
  );
});

test("only runner test counts support totals, not durations, file counts or test names", () => {
  for (const log of [
    "ℹ tests 5\nℹ pass 5\nℹ duration_ms 12.34",
    "ok 12 - retries after 12 passed attempts\n# tests 5\n# pass 5",
    "Test Suites: 12 passed, 12 total\nTests: 5 passed, 5 total",
    "Test Files  12 passed (12)\n      Tests  5 passed (5)\n Duration 12ms",
    "=== 5 passed in 12.00s ===",
    "  5 passing (12ms)",
    "Ran 5 tests in 12.0s",
    "test result: ok. 5 passed; 0 failed; 12 ignored",
  ]) {
    assert.match(
      testClaimGap({ claim: "12 tests passed.", runs: [run({ log })] }),
      /does not show 12/,
      log,
    );
    assert.equal(testClaimGap({ claim: "5 tests passed.", runs: [run({ log })] }), null, log);
  }
});

test("logText joins the text parts of a tool result and keeps the tail", () => {
  const content = [
    { type: "text", text: "a".repeat(5000) },
    { type: "image", data: "x" },
    { type: "text", text: "# fail 0" },
  ];
  const text = logText(content);
  assert.ok(text.endsWith("# fail 0"));
  assert.ok(text.length <= 4000);
  assert.equal(logText(undefined), "");
  assert.equal(logText("raw output"), "raw output");
});

const BIG_LOG = `${"ok\n".repeat(3)}# tests 40\n# pass 40\n# fail 0\n`;

test("a count of tests the work added or touched is not the run's total", () => {
  for (const claim of [
    "I added 3 tests and all pass.",
    "Updated 2 test files, and the tests pass.",
    "Wrote 3 new tests; they pass.",
    "The 2 tests I fixed pass now.",
    "I touched 4 specs and everything is green.",
  ]) {
    assert.equal(testClaimGap({ claim, runs: [run({ log: BIG_LOG })], edited: true }), null, claim);
  }
});

test("a count that is given as the run's total is still checked against the log", () => {
  for (const claim of [
    "All 12 tests pass.",
    "12 tests passed.",
    "12/12 tests pass.",
    "12 of 12 tests passed.",
  ]) {
    assert.match(
      testClaimGap({ claim, runs: [run({ log: BIG_LOG })], edited: true }),
      /does not show 12/,
      claim,
    );
  }
  for (const claim of ["All 40 tests pass.", "40 tests passed.", "40/40 tests pass."]) {
    assert.equal(testClaimGap({ claim, runs: [run({ log: BIG_LOG })], edited: true }), null, claim);
  }
});

const CARGO_LOG = `running 12 tests
test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out

   Doc-tests app

running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
`;

test("a log with an empty section after a passing one still shows tests ran", () => {
  for (const log of [
    CARGO_LOG,
    "# tests 0\n# pass 0\n# fail 0\n\n# tests 7\n# pass 7\n# fail 0\n",
    "Ran 0 tests in 0.0s\n\nRan 4 tests in 0.2s\n\nOK\n",
    "collected 0 items\n\ncollected 9 items\n\n9 passed in 0.3s\n",
  ])
    assert.equal(
      testClaimGap({ claim: "Tests pass.", runs: [run({ log })], edited: true }),
      null,
      log,
    );
});

test("a log where every section is empty still shows no tests ran", () => {
  assert.match(
    testClaimGap({
      claim: "Tests pass.",
      runs: [
        run({
          log: "running 0 tests\ntest result: ok. 0 passed; 0 failed\n\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed\n",
        }),
      ],
      edited: true,
    }),
    /no tests ran/,
  );
});

test("a test name that mentions failures is not a failure report", () => {
  for (const log of [
    "✔ retries after 3 failures (0.4ms)\n# tests 5\n# pass 5\n# fail 0\n",
    "ok 1 - gives up after 2 failed attempts\n# tests 1\n# pass 1\n# fail 0\n",
    "  PASS src/retry.test.js\n    ✓ reports 3 failing hosts (2 ms)\nTests: 4 passed, 4 total\n",
    "test retries_after_3_failures ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored\n",
  ])
    assert.equal(
      testClaimGap({ claim: "Tests pass.", runs: [run({ log })], edited: true }),
      null,
      log,
    );
});

test("runner summary lines for a failure still count as failures", () => {
  for (const log of [
    "ℹ tests 5\nℹ pass 4\nℹ fail 1\n",
    "test result: FAILED. 3 passed; 1 failed; 0 ignored\n",
    "=========== 1 failed, 3 passed in 0.12s ===========\n",
    "--- FAIL: TestRetry (0.00s)\nFAIL\n",
    "Test Files  1 failed | 2 passed (3)\n      Tests  1 failed | 8 passed (9)\n",
    "  3 passing (10ms)\n  2 failing\n",
  ])
    assert.match(
      testClaimGap({ claim: "Tests pass.", runs: [run({ log })], edited: true }),
      /reports failures/,
      log,
    );
});

test("a total split over several suites is the sum of one runner's counts", () => {
  const cargo = [33, 0, 25].map((n) => `test result: ok. ${n} passed; 0 failed;`).join("\n");
  const gap = (claim, log) => testClaimGap({ claim, runs: [run({ log })], edited: true });
  assert.equal(gap("All 58 tests passed.", cargo), null);
  assert.equal(gap("All 33 tests passed.", cargo), null);
  assert.match(gap("All 57 tests passed.", cargo), /does not show 57/);
  // Two suites of the same size count twice; one runner's two summary lines do not.
  assert.equal(gap("All 10 tests pass.", "=== 5 passed in 1s ===\n=== 5 passed in 1s ==="), null);
  assert.match(gap("All 10 tests pass.", "# tests 5\n# pass 5\n# fail 0"), /does not show 10/);
});

test("Swift and Zig summaries back a total", () => {
  for (const log of [
    "Executed 12 tests, with 0 failures (0 unexpected) in 0.1 seconds",
    "✔ Test run with 12 tests in 3 suites passed after 0.1 seconds.",
    "Build Summary: 5/5 steps succeeded; 12/12 tests passed",
  ]) {
    assert.equal(testClaimGap({ claim: "12 tests pass.", runs: [run({ log })] }), null, log);
    assert.match(testClaimGap({ claim: "5 tests pass.", runs: [run({ log })] }), /not show 5/, log);
  }
});
