import assert from "node:assert/strict";
import test from "node:test";
import { prTitleErrors } from "./pr-title.mjs";

test("Conventional Commit PR titles pass, including a scope and a breaking-change mark", () => {
  for (const title of [
    "feat: add a toast",
    "fix(until): a failed plan save cannot bring back a stopped run (#180)",
    "feat(api)!: drop the old endpoint",
    "chore(deps): update weekly patch and digest updates",
    "measure: compare skill ranking",
    "docs(agents): keep only the rules no check enforces",
    "refactor: split the parser",
    "test: cover the ledger export",
    "perf: cache the outline",
    "style: tidy imports",
    "ci: check PR titles",
    "build: pin node",
    "revert: undo the footer meter",
  ])
    assert.deepEqual(prTitleErrors(title), [], title);
});

test("a PR title that is not a Conventional Commit fails, and the error names the fix", () => {
  for (const title of [
    "Add a toast",
    "Feat: add a toast",
    "feature: add a toast",
    "feat add a toast",
    "feat:",
    "feat: ",
    "fix(): empty scope",
    "fix(until: unclosed scope",
    "",
  ]) {
    const errors = prTitleErrors(title);
    assert.equal(errors.length, 1, JSON.stringify(title));
    assert.match(errors[0], /is not a Conventional Commit/);
    assert.match(errors[0], /rename the PR to "<type>\(<scope>\): <subject>"/);
    assert.match(errors[0], /feat, fix/);
  }
});
