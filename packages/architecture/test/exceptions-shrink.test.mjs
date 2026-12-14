import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// The exceptions in packages-are-islands when this test was written. The list is
// shrink-only: deleting an entry is fine, adding one is not. `packages/$1/**` is
// the self-import carve-out, pinned too so a new pattern cannot hide beside it.
const PINNED = new Set([
  "packages/$1/**",
  "packages/code-search/ts-parser.mjs",
  "packages/guardrail/policy-bash.mjs",
  "packages/guardrail/policy-targets.mjs",
  "packages/router/config.mjs",
  "packages/router/parent-physical.mjs",
  "packages/subagents/cross-family.mjs",
  "packages/subagents/discover.mjs",
  "packages/subagents/spawn.mjs",
  "packages/web-fetch/fetch.mjs",
  "packages/web-fetch/format.mjs",
  "packages/workbench/screens.mjs",
]);

const RULES_FILE = fileURLToPath(new URL("../../../.pi/architecture.json", import.meta.url));

/** Entries of the packages-are-islands except list that are not pinned. */
function addedExceptions(rulesText) {
  const rule = JSON.parse(rulesText).rules?.find((r) => r.name === "packages-are-islands");
  return (rule?.except ?? []).filter((entry) => !PINNED.has(entry));
}

const message = (added) =>
  `The packages-are-islands except list in .pi/architecture.json is shrink-only and must not grow. ` +
  `Fix the boundary violation instead of adding an exception: share the code through shared/. ` +
  `New entries: ${added.join(", ")}`;

const withExcept = (except) =>
  JSON.stringify({ version: 1, rules: [{ name: "packages-are-islands", except }] });

test("this repository's except list has not grown", async () => {
  const added = addedExceptions(await readFile(RULES_FILE, "utf8"));
  assert.deepEqual(added, [], message(added));
});

test("removing an exception passes", () => {
  const fewer = [...PINNED].filter((entry) => entry !== "packages/workbench/screens.mjs");
  assert.deepEqual(addedExceptions(withExcept(fewer)), []);
  assert.deepEqual(addedExceptions(withExcept([])), []);
});

test("adding an exception fails and names it", () => {
  const added = addedExceptions(withExcept([...PINNED, "packages/doctor/checks.mjs"]));
  assert.deepEqual(added, ["packages/doctor/checks.mjs"]);
  assert.match(message(added), /Fix the boundary violation instead/);
  assert.match(message(added), /packages\/doctor\/checks\.mjs/);
});
