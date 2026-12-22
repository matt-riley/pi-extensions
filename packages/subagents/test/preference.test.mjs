import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { isReadOnlyToolset } from "../policy.mjs";
import { readPreference, savePreference } from "../preference.mjs";

test("the last /subagents choice is remembered; anything unreadable is off", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-subagents-pref-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "agent");
  assert.equal(readPreference(dir), false, "nothing saved");
  assert.equal(savePreference(dir, true), true);
  assert.equal(readPreference(dir), true);
  assert.equal(savePreference(dir, false), true);
  assert.equal(readPreference(dir), false);
  assert.deepEqual(readdirSync(dir), ["subagents.json"], "no temp file left behind");
  for (const bad of ["{", "null", '{"enabled":"yes"}', '{"enabled":1}']) {
    writeFileSync(path.join(dir, "subagents.json"), bad);
    assert.equal(readPreference(dir), false, bad);
  }
});

test("a preference that cannot be saved is reported, not thrown", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-subagents-pref-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "not-a-directory");
  writeFileSync(file, "");
  assert.equal(savePreference(file, true), false);
});

test("a toolset without edit or write is read-only", () => {
  assert.equal(isReadOnlyToolset(["read", "bash"]), true);
  assert.equal(isReadOnlyToolset(["read", "edit"]), false);
  assert.equal(isReadOnlyToolset(["write"]), false);
});
