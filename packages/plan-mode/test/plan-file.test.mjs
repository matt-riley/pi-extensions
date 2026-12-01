import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { atomicWriteFile, preparePlanWrite, resolvePlanFile } from "../plan-file.mjs";

const BASE = "/proj/PLAN.md";
const noAlt = () => false;

test("first write with no existing file -> base", () => {
  assert.equal(
    resolvePlanFile({ base: BASE, plan: "p", existing: null, lastWritten: null, altTaken: noAlt }),
    BASE,
  );
});

test("existing is what we last wrote -> base", () => {
  assert.equal(
    resolvePlanFile({ base: BASE, plan: "p2", existing: "p1", lastWritten: "p1", altTaken: noAlt }),
    BASE,
  );
});

test("existing equals the new plan -> base (idempotent, survives restart)", () => {
  assert.equal(
    resolvePlanFile({ base: BASE, plan: "p1", existing: "p1", lastWritten: null, altTaken: noAlt }),
    BASE,
  );
});

test("existing differs from lastWritten -> .2", () => {
  assert.equal(
    resolvePlanFile({
      base: BASE,
      plan: "p2",
      existing: "edited",
      lastWritten: "p1",
      altTaken: noAlt,
    }),
    `${BASE}.2`,
  );
});

test("repeated revisions after an edit -> .2 then .3", () => {
  const taken = new Set([2]);
  assert.equal(
    resolvePlanFile({
      base: BASE,
      plan: "p3",
      existing: "edited",
      lastWritten: "p2",
      altTaken: (n) => taken.has(n),
    }),
    `${BASE}.3`,
  );
});

test("unknown existing (lastWritten null) -> .2", () => {
  assert.equal(
    resolvePlanFile({
      base: BASE,
      plan: "p2",
      existing: "stale",
      lastWritten: null,
      altTaken: noAlt,
    }),
    `${BASE}.2`,
  );
});

test("revision after landing on .2 overwrites .2 in place", () => {
  // owned points at base.2 (a prior revision landed there); existing is read
  // from base.2 and matches what we last wrote there -> overwrite base.2,
  // not base and not a new alternate.
  assert.equal(
    resolvePlanFile({
      base: BASE,
      plan: "p3",
      existing: "p2",
      lastWritten: "p2",
      owned: `${BASE}.2`,
      altTaken: noAlt,
    }),
    `${BASE}.2`,
  );
});

test("idempotent rewrite of an owned alternate stays in place", () => {
  assert.equal(
    resolvePlanFile({
      base: BASE,
      plan: "p2",
      existing: "p2",
      lastWritten: null,
      owned: `${BASE}.2`,
      altTaken: noAlt,
    }),
    `${BASE}.2`,
  );
});

test("user edit of the owned .2 pushes to .3", () => {
  // .2 exists (it's the owned file itself), so altTaken(2) reports taken and
  // the loop moves to .3.
  const taken = new Set([2]);
  assert.equal(
    resolvePlanFile({
      base: BASE,
      plan: "p3",
      existing: "hand-edited",
      lastWritten: "p2",
      owned: `${BASE}.2`,
      altTaken: (n) => taken.has(n),
    }),
    `${BASE}.3`,
  );
});

test("owned file missing (deleted) -> recreate owned path", () => {
  assert.equal(
    resolvePlanFile({
      base: BASE,
      plan: "p3",
      existing: null,
      lastWritten: "p2",
      owned: `${BASE}.2`,
      altTaken: noAlt,
    }),
    `${BASE}.2`,
  );
});

test("alt collision loop skips taken numbers", () => {
  const taken = new Set([2, 3]);
  assert.equal(
    resolvePlanFile({
      base: BASE,
      plan: "p",
      existing: "edited",
      lastWritten: "p0",
      altTaken: (n) => taken.has(n),
    }),
    `${BASE}.4`,
  );
});

test("atomicWriteFile writes and replaces content, leaves no temp files", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "plan-file-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "PLAN.md");
  await atomicWriteFile(file, "one");
  assert.equal(await readFile(file, "utf8"), "one");
  await atomicWriteFile(file, "two");
  assert.equal(await readFile(file, "utf8"), "two");
  assert.deepEqual(await readdir(dir), ["PLAN.md"]);
});

test("atomicWriteFile creates missing parent directories", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "plan-file-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, ".pi", "PLAN.md");
  await atomicWriteFile(file, "one");
  assert.equal(await readFile(file, "utf8"), "one");
  assert.deepEqual(await readdir(path.join(dir, ".pi")), ["PLAN.md"]);
});

test("atomicWriteFile cleans up temp on failure", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "plan-file-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "PLAN.md");
  await writeFile(file, "keep");
  // The parent path segment is a plain file, not a directory, so even
  // mkdir(recursive) cannot make the target's directory (ENOTDIR) and the
  // write fails.
  const blocker = path.join(dir, "blocked-file");
  await writeFile(blocker, "not a dir");
  await assert.rejects(() => atomicWriteFile(path.join(blocker, "PLAN.md"), "x"));
  assert.deepEqual(await readdir(dir), ["PLAN.md", "blocked-file"]);
});

const DELEGATED_BLOCK = [
  "<!-- delegated-task:start -->",
  "## Delegated task handoff",
  "- Objective: keep plan in place",
  "<!-- delegated-task:end -->",
].join("\n");

test("existing differing only by a /handoff delegated-task block stays in place and preserves it", () => {
  const existing = `# Plan v1\n\n1. Step A\n\n${DELEGATED_BLOCK}\n`;
  const result = preparePlanWrite({
    base: BASE,
    plan: "# Plan v2\n\n1. Step B",
    existing,
    lastWritten: "# Plan v1\n\n1. Step A",
    owned: BASE,
    altTaken: noAlt,
  });
  assert.equal(result.path, BASE);
  assert.equal(result.content, `# Plan v2\n\n1. Step B\n\n${DELEGATED_BLOCK}\n`);
});

test("repeated /handoff updates followed by plan revisions keep updating base in place", () => {
  const updatedDelegated = [
    "<!-- delegated-task:start -->",
    "## Delegated task handoff",
    "- Objective: updated handoff",
    "<!-- delegated-task:end -->",
  ].join("\n");
  const lastWritten = `# Plan v2\n\n1. Step B\n\n${DELEGATED_BLOCK}\n`;
  const existing = `# Plan v2\n\n1. Step B\n\n${updatedDelegated}\n`;
  const result = preparePlanWrite({
    base: BASE,
    plan: "# Plan v3\n\n1. Step C",
    existing,
    lastWritten,
    owned: BASE,
    altTaken: noAlt,
  });
  assert.equal(result.path, BASE);
  assert.equal(result.content, `# Plan v3\n\n1. Step C\n\n${updatedDelegated}\n`);
});

test("user edit outside delegated-task block still allocates .2 without clobbering", () => {
  const existing = `# User edited plan\n\n1. Custom step\n\n${DELEGATED_BLOCK}\n`;
  const result = preparePlanWrite({
    base: BASE,
    plan: "# Plan v2\n\n1. Step B",
    existing,
    lastWritten: "# Plan v1\n\n1. Step A",
    owned: BASE,
    altTaken: noAlt,
  });
  assert.equal(result.path, `${BASE}.2`);
  assert.equal(result.content, "# Plan v2\n\n1. Step B");
});

test("malformed unclosed delegated-task marker allocates .2 conservatively", () => {
  const existing = "# Plan v1\n\n1. Step A\n\n<!-- delegated-task:start -->\nunclosed";
  const result = preparePlanWrite({
    base: BASE,
    plan: "# Plan v2",
    existing,
    lastWritten: "# Plan v1\n\n1. Step A",
    owned: BASE,
    altTaken: noAlt,
  });
  assert.equal(result.path, `${BASE}.2`);
});
