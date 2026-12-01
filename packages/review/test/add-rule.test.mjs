import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  addUserRule,
  analyzeComparisons,
  buildRuleCompareRequest,
  formatCompareReport,
  ruleFilePath,
  runRulesAdd,
  runRulesScaffold,
} from "../add-rule.mjs";
import { loadUserRules } from "../rules.mjs";

const temporaryDirectories = [];

after(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pi-review-add-rule-"));
  temporaryDirectories.push(dir);
  return dir;
}

function writeRule(dir, filename, body) {
  const rulesDir = join(dir, ".agents", "rules");
  mkdirSync(rulesDir, { recursive: true });
  writeFileSync(join(rulesDir, filename), body);
}

const PROPOSED = {
  name: "no-console-log",
  subject: "debug logging left in production paths",
  requirement: "Do not add console.log calls outside test files",
  purpose: "Keep runtime output quiet in shipped code",
};

const EXISTING_USER = `---
name: no-drive-by-format
subject: unrelated formatting mixed into a functional change
requirement: Do not reformat or reorder code outside the lines the task touches
purpose: Keep review focused on what changed for a reason
---
`;

function distinctAnswers(ruleIds) {
  return Object.fromEntries(
    ruleIds.map((id) => [`cmp_${id}`, { type: "choice", choice: "distinct" }]),
  );
}

test("analyzeComparisons rejects covered or conflict", () => {
  const result = analyzeComparisons(
    {
      cmp_overengineered: { type: "choice", choice: "distinct" },
      "cmp_no-drive-by-format": { type: "choice", choice: "covered" },
    },
    ["overengineered", "no-drive-by-format"],
  );
  assert.equal(result.ok, true);
  assert.equal(result.canWrite, false);
  assert.deepEqual(
    result.blocking.map((entry) => entry.id),
    ["no-drive-by-format"],
  );
});

test("analyzeComparisons rejects unusable answers", () => {
  const result = analyzeComparisons(
    {
      cmp_overengineered: { type: "choice", choice: "" },
    },
    ["overengineered"],
  );
  assert.equal(result.ok, false);
});

test("buildRuleCompareRequest validates state and questions", () => {
  const dir = tempDir();
  writeRule(dir, "no-drive-by-format.md", EXISTING_USER);
  const { state, questions } = buildRuleCompareRequest(dir, PROPOSED, "");
  assert.ok(state.proposed.name);
  assert.ok(state.existing.length > 0);
  assert.ok("cmp_overengineered" in questions);
  assert.ok("cmp_no-drive-by-format" in questions);
});

test("distinct, approved, writes the rule file", async () => {
  const dir = tempDir();
  writeRule(dir, "no-drive-by-format.md", EXISTING_USER);
  const { questions } = buildRuleCompareRequest(dir, PROPOSED, "Examples go in the body.");
  const ruleIds = Object.keys(questions).map((key) => key.slice(4));
  const target = ruleFilePath(dir, PROPOSED.name);
  const result = await addUserRule({
    repoRoot: dir,
    fields: PROPOSED,
    body: "Examples go in the body.",
    ask: async () => ({ answers: distinctAnswers(ruleIds) }),
    approve: async () => true,
  });
  assert.equal(result.written, true);
  assert.ok(existsSync(target));
  const text = readFileSync(target, "utf8");
  assert.match(text, /^---\nname: no-console-log\n/);
  assert.match(text, /Examples go in the body\./);
});

test("covered or conflict shown and rejected writes nothing", async () => {
  const dir = tempDir();
  const { questions } = buildRuleCompareRequest(dir, PROPOSED, "");
  const ruleIds = Object.keys(questions).map((key) => key.slice(4));
  const answers = distinctAnswers(ruleIds);
  answers[`cmp_${ruleIds[0]}`] = { type: "choice", choice: "conflict" };
  const target = ruleFilePath(dir, PROPOSED.name);
  const result = await addUserRule({
    repoRoot: dir,
    fields: PROPOSED,
    ask: async () => ({ answers }),
    approve: async () => true,
  });
  assert.equal(result.written, false);
  assert.equal(result.reason, "blocking-relation");
  assert.equal(existsSync(target), false);
  const report = formatCompareReport(result.analysis);
  assert.match(report, /conflict/i);
});

test("unusable Jev answer writes nothing", async () => {
  const dir = tempDir();
  const result = await addUserRule({
    repoRoot: dir,
    fields: PROPOSED,
    ask: async () => ({
      answers: { cmp_overengineered: { type: "choice", choice: "not-a-relation" } },
    }),
    approve: async () => true,
  });
  assert.equal(result.written, false);
  assert.equal(result.reason, "unusable-answer");
});

test("addUserRule round-trips tricky scalars through loadUserRules", async () => {
  const dir = tempDir();
  const fields = {
    name: "odd-scalars",
    subject: '"quoted label"',
    requirement: "Require: keep colon space",
    purpose: "# not a yaml comment",
    applicability: "message",
  };
  const { questions } = buildRuleCompareRequest(dir, fields, "");
  const ruleIds = Object.keys(questions).map((key) => key.slice(4));
  const result = await addUserRule({
    repoRoot: dir,
    fields,
    ask: async () => ({ answers: distinctAnswers(ruleIds) }),
    approve: async () => true,
  });
  assert.equal(result.written, true);
  const warnings = [];
  const loaded = loadUserRules(dir, (message) => warnings.push(message));
  assert.deepEqual(warnings, []);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, "odd-scalars");
  assert.equal(loaded[0].label, '"quoted label"');
  assert.match(loaded[0].question.instructions, /Require: keep colon space/);
  assert.match(loaded[0].question.instructions, /# not a yaml comment/);
  assert.equal(loaded[0].requires, "message");
});

test("multi-line field values are refused and nothing is written", async () => {
  const dir = tempDir();
  const fields = {
    ...PROPOSED,
    subject: "first line\ninjected: applicability: task",
  };
  const target = ruleFilePath(dir, PROPOSED.name);
  const result = await addUserRule({
    repoRoot: dir,
    fields,
    ask: async () => {
      throw new Error("Jev should not run for invalid fields");
    },
    approve: async () => true,
  });
  assert.equal(result.written, false);
  assert.equal(result.reason, "invalid");
  assert.match(result.detail, /single line/i);
  assert.equal(existsSync(target), false);
});

test("existing rule file name is refused", async () => {
  const dir = tempDir();
  writeRule(
    dir,
    "no-console-log.md",
    `---
name: no-console-log
subject: old
requirement: old
purpose: old
---
`,
  );
  const result = await addUserRule({
    repoRoot: dir,
    fields: PROPOSED,
    ask: async () => {
      throw new Error("Jev should not run when the file exists");
    },
    approve: async () => true,
  });
  assert.equal(result.written, false);
  assert.equal(result.reason, "exists");
});

const FLAGS =
  '--name no-console-log --subject "debug logging" --requirement "no console.log" --purpose "quiet output"';
const noOverlap = async ({ questions }) => ({
  answers: Object.fromEntries(
    Object.keys(questions).map((key) => [key, { type: "choice", choice: "distinct" }]),
  ),
});

test("/rules add --scaffold typescript writes rule and default scaffold", async () => {
  const dir = tempDir();
  const result = await runRulesAdd({
    args: `add ${FLAGS} --scaffold typescript`,
    repoRoot: dir,
    ask: noOverlap,
    ui: { confirm: async () => true },
  });
  assert.equal(result.ok, true, result.message);
  assert.ok(existsSync(ruleFilePath(dir, "no-console-log")));
  assert.equal(result.scaffold.kind, "typescript");
  assert.equal(result.scaffold.dir, join(dir, ".pi", "lint-rules", "no-console-log"));
  assert.ok(existsSync(join(result.scaffold.dir, "plugin.mjs")));
  assert.match(result.message, /Scaffolded typescript/);
});

test("/rules add --scaffold-dir uses the custom directory", async () => {
  const dir = tempDir();
  const target = join(dir, "custom");
  const result = await runRulesAdd({
    args: `add ${FLAGS} --scaffold go-analysis --scaffold-dir ${target}`,
    repoRoot: dir,
    ask: noOverlap,
    ui: { confirm: async () => true },
  });
  assert.equal(result.scaffold.dir, target);
  assert.ok(result.scaffold.files.length > 0);
});

test("/rules add rejects an invalid --scaffold kind before writing", async () => {
  const dir = tempDir();
  const result = await runRulesAdd({
    args: `add ${FLAGS} --scaffold python`,
    repoRoot: dir,
    ask: noOverlap,
    ui: { confirm: async () => true },
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /unknown --scaffold/);
  assert.equal(existsSync(ruleFilePath(dir, "no-console-log")), false);
});

test("/rules add without select does not offer a scaffold", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "package.json"), "{}");
  const result = await runRulesAdd({
    args: `add ${FLAGS}`,
    repoRoot: dir,
    ask: noOverlap,
    ui: { confirm: async () => true },
  });
  assert.equal(result.ok, true);
  assert.equal(result.scaffold, undefined);
  assert.equal(existsSync(join(dir, ".pi", "lint-rules")), false);
});

test("/rules add interactive select can pick a detected kind or skip", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "package.json"), "{}");
  let options;
  const picked = await runRulesAdd({
    args: `add ${FLAGS}`,
    repoRoot: dir,
    ask: noOverlap,
    ui: {
      confirm: async () => true,
      select: async (_title, opts) => {
        options = opts;
        return "typescript";
      },
    },
  });
  assert.deepEqual(options, ["Skip (judgement rule only)", "typescript"]);
  assert.equal(picked.scaffold.kind, "typescript");

  const dir2 = tempDir();
  writeFileSync(join(dir2, "package.json"), "{}");
  const skipped = await runRulesAdd({
    args: `add ${FLAGS}`,
    repoRoot: dir2,
    ask: noOverlap,
    ui: { confirm: async () => true, select: async (_t, opts) => opts[0] },
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.scaffold, undefined);
});

test("/rules scaffold writes a scaffold, default and --dir", () => {
  const dir = tempDir();
  const result = runRulesScaffold({ args: "scaffold go-ruleguard no-x", repoRoot: dir });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.scaffold.dir, join(dir, ".pi", "lint-rules", "no-x"));
  const target = join(dir, "elsewhere");
  const custom = runRulesScaffold({
    args: `scaffold typescript no-y --dir ${target}`,
    repoRoot: dir,
  });
  assert.equal(custom.scaffold.dir, target);
  assert.equal(runRulesScaffold({ args: "scaffold typescript", repoRoot: dir }).ok, false);
  assert.equal(runRulesScaffold({ args: "scaffold bogus no-z", repoRoot: dir }).ok, false);
});
