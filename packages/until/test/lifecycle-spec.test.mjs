import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

import { IDLE_LIMIT } from "../climb.mjs";
import { canResume } from "../lifecycle.mjs";

// The TLA+ model in specs/climb-lifecycle checks what step() may do; these
// tests keep its names in step with the code so the model cannot quietly drift.
const root = new URL("../../../", import.meta.url);
const source = readFileSync(new URL("packages/until/lifecycle.mjs", root), "utf8");
const spec = readFileSync(new URL("specs/climb-lifecycle/ClimbLifecycle.tla", root), "utf8");
const specDir = new URL("specs/climb-lifecycle/", root);
const configs = readdirSync(specDir)
  .filter((name) => name.endsWith(".cfg"))
  .map((name) => ({ name, text: readFileSync(new URL(name, specDir), "utf8") }));

/** The string literals in a TLA+ set definition such as `Phases == {"a", "b"}`. */
function specSet(name) {
  const match = new RegExp(`^${name}\\s*==\\s*\\{([^}]*)\\}`, "m").exec(spec);
  assert.ok(match, `the spec defines ${name}`);
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
}

const unique = (values) => [...new Set(values)].sort();
const camel = (name) => name.replace(/(^|_)(\w)/g, (_, _sep, c) => c.toUpperCase());

const codeEvents = unique([...source.matchAll(/case "(\w+)":/g)].map((m) => m[1]));
// A phase is set as `phase: "x"`, passed to leave(state, "x", …), or listed in RESUMABLE.
const codePhases = unique([
  ...[...source.matchAll(/phase: "(\w+)"/g)].map((m) => m[1]),
  ...[...source.matchAll(/leave\([^,]*,\s*"(\w+)"/g)].map((m) => m[1]),
  ...[...source.matchAll(/RESUMABLE\s*=\s*new Set\(\[([^\]]*)\]\)/g)].flatMap((m) =>
    [...m[1].matchAll(/"(\w+)"/g)].map((s) => s[1]),
  ),
]);

test("the spec models every event step() handles, and no others", () => {
  assert.ok(codeEvents.length >= 8, `found step() events: ${codeEvents}`);
  assert.deepEqual(specSet("Events"), codeEvents);
});

test("every event has its own action in the spec's Next", () => {
  const next = /^Next\s*==([\s\S]*?)^\s*$/m.exec(spec)?.[1] ?? "";
  for (const event of codeEvents) {
    const action = camel(event);
    assert.match(spec, new RegExp(`^${action}\\b.*==`, "m"), `${action} is defined`);
    assert.match(next, new RegExp(`\\b${action}\\b`), `${action} is in Next`);
  }
});

test("the spec's phases are the phases step() can move to", () => {
  assert.deepEqual(specSet("Phases"), codePhases);
});

test("the spec's resumable phases are exactly the ones canResume accepts", () => {
  const resumable = codePhases.filter((phase) => canResume(phase));
  assert.deepEqual(specSet("Resumable"), resumable);
});

test("every config checks the real idle limit", () => {
  assert.equal(configs.length, 4, `found configs: ${configs.map((c) => c.name)}`);
  for (const { name, text } of configs)
    assert.match(text, new RegExp(`IdleLimit\\s*=\\s*${IDLE_LIMIT}\\b`), name);
});
