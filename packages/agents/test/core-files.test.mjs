import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  formatGoalsReport,
  formatPrinciplesReport,
  loadGoals,
  loadPrinciples,
  parsePrinciplesMarkdown,
  validateGoalsDocument,
} from "../core-files.mjs";

function makeTempProject(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agents-core-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, ".pi"), { recursive: true });
  return dir;
}

const trustedCtx = { isProjectTrusted: () => true };
const untrustedCtx = { isProjectTrusted: () => false };

describe("trust boundary", () => {
  it("refuses to read principles or goals when project is untrusted and never creates files", (t) => {
    const cwd = makeTempProject(t);
    writeFileSync(path.join(cwd, ".pi", "principles.md"), "- P1: Keep runtime deps at zero.\n");
    writeFileSync(path.join(cwd, ".pi", "goals.json"), JSON.stringify({ version: 1, goals: [] }));

    const p = loadPrinciples(cwd, untrustedCtx);
    assert.equal(p.ok, false);
    assert.equal(p.untrusted, true);
    assert.equal(p.principles.length, 0);
    assert.match(p.errors[0], /untrusted|not trusted/i);

    const g = loadGoals(cwd, {});
    assert.equal(g.ok, false);
    assert.equal(g.untrusted, true);
    assert.equal(g.goals.length, 0);

    const throwing = loadGoals(cwd, {
      isProjectTrusted() {
        throw new Error("boom");
      },
    });
    assert.equal(throwing.ok, false);
    assert.equal(throwing.untrusted, true);
  });

  it("never creates missing files in trusted projects", (t) => {
    const cwd = makeTempProject(t);
    const p = loadPrinciples(cwd, trustedCtx);
    const g = loadGoals(cwd, trustedCtx);
    assert.equal(p.ok, false);
    assert.equal(g.ok, false);
    assert.equal(existsSync(path.join(cwd, ".pi", "principles.md")), false);
    assert.equal(existsSync(path.join(cwd, ".pi", "goals.json")), false);
  });
});

describe("parsePrinciplesMarkdown", () => {
  it("parses stable ids, hard invariants, instead-of clauses, and enforcing checks", () => {
    const md = [
      "# Design Principles",
      "",
      "- **P1** [hard invariant]: Zero runtime dependencies (instead of npm runtime packages; enforced by scripts/check-conventions.mjs)",
      "- P2: Prefer pure .mjs modules instead of putting logic in index.ts; check: node --test",
      "* [P3]: Fail closed on missing evidence",
      "",
      "```md",
      "- Not a real principle inside a code block",
      "```",
    ].join("\n");

    const res = parsePrinciplesMarkdown(md);
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.equal(res.principles.length, 3);
    assert.equal(res.principles[0].id, "P1");
    assert.equal(res.principles[0].hardInvariant, true);
    assert.match(res.principles[0].insteadOf, /npm runtime packages/);
    assert.match(res.principles[0].enforcedBy, /check-conventions.mjs/);
    assert.equal(res.principles[1].id, "P2");
    assert.equal(res.principles[1].hardInvariant, false);
    assert.match(res.principles[1].insteadOf, /index.ts/);
    assert.match(res.principles[1].enforcedBy, /node --test/);
    assert.equal(res.principles[2].id, "P3");
    assert.equal(res.principles[2].hardInvariant, false);
  });

  it("reports duplicate ids, missing ids, empty statements, and empty files", () => {
    const dup = parsePrinciplesMarkdown("- P1: First\n- P1: Second\n");
    assert.equal(dup.ok, false);
    assert.ok(dup.errors.some((e) => /duplicate.*P1/i.test(e)));

    const missingId = parsePrinciplesMarkdown("- Always test first\n");
    assert.equal(missingId.ok, false);
    assert.ok(missingId.errors.some((e) => /missing.*id|P<n>/i.test(e)));

    const emptyStmt = parsePrinciplesMarkdown("- P1:\n");
    assert.equal(emptyStmt.ok, false);
    assert.ok(emptyStmt.errors.some((e) => /empty/i.test(e)));

    const none = parsePrinciplesMarkdown("# Empty\n\nJust prose.\n");
    assert.equal(none.ok, false);
    assert.ok(none.errors.some((e) => /no principles/i.test(e)));
  });
});

describe("validateGoalsDocument", () => {
  const validDoc = {
    $schema: "https://pi-extensions.mattriley.tools/schemas/goals.schema.json",
    version: 1,
    goals: [
      {
        id: "G2",
        subsystem: "startup",
        goal: "Extension load stays under 100ms",
        priority: 2,
        measure: { command: "node bench/load.mjs", direction: "lower", bar: 100, unit: "ms" },
        verification: "npm run check",
      },
      {
        id: "G1",
        subsystem: "check",
        goal: "npm run check stays fast",
        priority: 1,
        measure: {
          command: "node bench/check.mjs",
          direction: "lower",
          bar: 60,
          unit: "s",
          expectedWork: 1,
        },
        verification: "npm run check",
      },
    ],
  };

  it("accepts a valid goals document and sorts goals by priority ascending", () => {
    const res = validateGoalsDocument(validDoc);
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(
      res.goals.map((g) => g.id),
      ["G1", "G2"],
    );
  });

  it("rejects unknown keys, duplicate ids, missing measure, wrong version, and prototype keys", () => {
    const unknownTop = validateGoalsDocument({ ...validDoc, extra: true });
    assert.equal(unknownTop.ok, false);
    assert.ok(unknownTop.errors.some((e) => /unknown key.*extra/i.test(e)));

    const unknownGoal = validateGoalsDocument({
      version: 1,
      goals: [{ ...validDoc.goals[0], mystery: 1 }],
    });
    assert.equal(unknownGoal.ok, false);
    assert.ok(unknownGoal.errors.some((e) => /unknown key.*mystery/i.test(e)));

    const missingMeasure = validateGoalsDocument({
      version: 1,
      goals: [{ id: "G1", subsystem: "s", goal: "g", priority: 1, verification: "npm test" }],
    });
    assert.equal(missingMeasure.ok, false);
    assert.ok(missingMeasure.errors.some((e) => /measure/i.test(e)));

    const dupIds = validateGoalsDocument({
      version: 1,
      goals: [validDoc.goals[0], { ...validDoc.goals[1], id: "G2" }],
    });
    assert.equal(dupIds.ok, false);
    assert.ok(dupIds.errors.some((e) => /duplicate.*G2/i.test(e)));

    const badVersion = validateGoalsDocument({ version: 2, goals: [] });
    assert.equal(badVersion.ok, false);
    assert.ok(badVersion.errors.some((e) => /version/i.test(e)));

    const proto = validateGoalsDocument(JSON.parse('{"version":1,"goals":[],"constructor":1}'));
    assert.equal(proto.ok, false);
    assert.ok(proto.errors.some((e) => /unknown key.*constructor/i.test(e)));
  });

  it("formats reports with validation details", (t) => {
    const cwd = makeTempProject(t);
    writeFileSync(
      path.join(cwd, ".pi", "principles.md"),
      "- P1 [hard invariant]: Zero runtime deps\n",
    );
    writeFileSync(path.join(cwd, ".pi", "goals.json"), JSON.stringify(validDoc));

    const pReport = formatPrinciplesReport(loadPrinciples(cwd, trustedCtx));
    assert.match(pReport, /P1/);
    assert.match(pReport, /hard invariant/i);

    const gReport = formatGoalsReport(loadGoals(cwd, trustedCtx));
    assert.match(gReport, /G1/);
    assert.match(gReport, /bar <= 60 s/);
  });
});
