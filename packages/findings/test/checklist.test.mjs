import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CHECKLIST,
  archiveFindings,
  describeOpen,
  findingsSection,
  mentionsAudit,
  readFindings,
  recordFindings,
} from "../checklist.mjs";

function folder(t) {
  const cwd = mkdtempSync(join(tmpdir(), "findings-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
const text = (cwd) => readFileSync(join(cwd, CHECKLIST), "utf8");

test("findings are saved as a checklist and closed with their evidence", (t) => {
  const cwd = folder(t);
  recordFindings(cwd, {
    add: ["Cache never expires — src/a.js:3", "Dead\n  export", "dead export"],
  });
  const { items, closed } = recordFindings(cwd, {
    update: [{ id: 1, status: "fixed", note: "node --test passes — 12 tests" }],
  });
  assert.equal(closed, 1);
  assert.equal(
    text(cwd),
    "# Audit findings\n\n" +
      "- [x] 1. Cache never expires - src/a.js:3 — fixed: node --test passes - 12 tests\n" +
      "- [ ] 2. Dead export\n",
  );
  assert.deepEqual(
    items.map(({ id, status, note }) => [id, status, note]),
    [
      [1, "fixed", "node --test passes - 12 tests"],
      [2, "open", ""],
    ],
  );
  assert.equal(describeOpen(items), "1 of 2 audit findings open:\n2. Dead export");
  recordFindings(cwd, { update: [{ id: 1, status: "open" }] });
  assert.match(text(cwd), /^- \[ \] 1\. Cache never expires - src\/a\.js:3$/m);
});

test("a bad update saves nothing", (t) => {
  const cwd = folder(t);
  recordFindings(cwd, { add: ["one", "two"] });
  const before = text(cwd);
  const good = { id: 1, status: "fixed", note: "done" };
  assert.throws(
    () => recordFindings(cwd, { update: [good, { id: 9, status: "fixed", note: "x" }] }),
    /There is no finding 9\. Nothing was saved\./,
  );
  assert.throws(
    () => recordFindings(cwd, { update: [good, { id: 2, status: "skipped", note: " " }] }),
    /Finding 2 needs a note/,
  );
  assert.equal(text(cwd), before);
});

test("what a person edits by hand is kept and counted", (t) => {
  const cwd = folder(t);
  recordFindings(cwd, { add: ["one", "two"] });
  writeFileSync(
    join(cwd, CHECKLIST),
    text(cwd).replace("- [ ] 1. one", "Ask Sam first.\n- [x] 1. one").trimEnd(),
  );
  const { items } = recordFindings(cwd, { add: ["three"] });
  assert.deepEqual(
    items.map((item) => item.status),
    ["fixed", "open", "open"],
  );
  assert.match(
    text(cwd),
    /Ask Sam first\.\n- \[x\] 1\. one\n- \[ \] 2\. two\n- \[ \] 3\. three\n$/,
  );
});

test("a new session sets a finished list aside, but adds to an unfinished one", (t) => {
  const cwd = folder(t);
  const now = new Date("2026-01-02T03:04:05Z");
  recordFindings(cwd, { add: ["one"] });
  recordFindings(cwd, { add: ["two"] }, { continuing: false, now });
  assert.equal(readFindings(cwd).length, 2);
  recordFindings(cwd, {
    update: [1, 2].map((id) => ({ id, status: "fixed", note: "done" })),
  });
  const { items } = recordFindings(cwd, { add: ["fresh"] }, { continuing: false, now });
  assert.deepEqual(
    items.map(({ id, text: said }) => [id, said]),
    [[1, "fresh"]],
  );
  assert.ok(readdirSync(join(cwd, ".pi/runs")).includes("findings-2026-01-02T03-04-05-000Z.md"));
});

test("without a checklist there is nothing to read or set aside", (t) => {
  const cwd = folder(t);
  assert.deepEqual(readFindings(cwd), []);
  assert.equal(archiveFindings(cwd), null);
  assert.equal(describeOpen([]), "No audit findings are saved here.");
  recordFindings(cwd, {});
  assert.deepEqual(readdirSync(cwd), []);
});

test("a long list is cut short with a count", (t) => {
  const cwd = folder(t);
  const { items } = recordFindings(cwd, { add: Array.from({ length: 13 }, (_, i) => `f${i}`) });
  assert.match(describeOpen(items), /\n10\. f9\nand 3 more$/);
});

test("prompts about an audit are told apart from other uses of the word", () => {
  for (const prompt of [
    "Conduct a fresh, independent audit of my setup",
    "For an audit, plan, or bare invocation, inspect and report.",
    "Is that the full audit done?",
    "Run two audits",
  ])
    assert.ok(mentionsAudit(prompt), prompt);
  for (const prompt of [
    "tailscaled[814]: audit: SSH login: user=me",
    "keep the counts auditable",
    "do some vocal auditions",
    undefined,
  ])
    assert.ok(!mentionsAudit(prompt), String(prompt));
});

test("the prompt section says to save findings, or that some are open", () => {
  const open = [{ id: 1, text: "one", status: "open" }];
  const section = (prompt, items, active) => findingsSection({ prompt, items, active });
  assert.match(
    section("audit this", [], false),
    /save each finding with the `audit_findings` tool/,
  );
  assert.match(section("audit this", open, false), /Audit findings are still open/);
  assert.match(section("carry on", open, true), /before you say what is left/);
  assert.equal(section("carry on", open, false), null);
  assert.equal(section("carry on", [], true), null);
});
