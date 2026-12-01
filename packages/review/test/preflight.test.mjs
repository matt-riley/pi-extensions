import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildImportGraph, parseImports } from "../imports.mjs";
import extension from "../index.ts";
import {
  extractAddedLines,
  findAffectedTests,
  formatPreflight,
  parsePreflightArgs,
  preflightDiffSelector,
  runPreflight,
  scanDebugMarkers,
  scanLoweredBar,
} from "../preflight.mjs";
import { disableGitSigning } from "../../../shared/test/no-git-signing.mjs";

disableGitSigning();

test("parseImports reads static, type-only, multiline, re-export, dynamic, and require edges", () => {
  const src = [
    '// import { ignored } from "./comment.mjs";',
    '/* export * from "./block-comment.mjs"; */',
    'import "./side-effect.mjs";',
    'import type { Foo } from "./types.ts";',
    "import {",
    "  alpha,",
    "  beta,",
    '} from "./multi.mjs";',
    'export { gamma } from "./reexport.mjs";',
    'const lazy = () => import("./lazy.mjs");',
    "const dyn = (p) => import(p);",
    'const cjs = require("./cjs.cjs");',
  ].join("\n");

  const parsed = parseImports(src);
  assert.deepEqual(
    parsed.imports.map((r) => [r.source, r.typeOnly, r.line]),
    [
      ["./side-effect.mjs", false, 3],
      ["./types.ts", true, 4],
      ["./multi.mjs", false, 5],
      ["./cjs.cjs", false, 12],
    ],
  );
  assert.deepEqual(
    parsed.reexports.map((r) => [r.source, r.line]),
    [["./reexport.mjs", 9]],
  );
  assert.deepEqual(
    parsed.dynamicImports.map((r) => [r.specifier, r.line]),
    [
      ["./lazy.mjs", 10],
      [null, 11],
    ],
  );
});

test("parsePreflightArgs and preflightDiffSelector handle worktree, staged, and refs", () => {
  assert.deepEqual(parsePreflightArgs(""), { scope: "worktree", ref: undefined });
  assert.deepEqual(parsePreflightArgs("worktree"), { scope: "worktree", ref: undefined });
  assert.deepEqual(parsePreflightArgs("staged"), { scope: "staged", ref: undefined });
  assert.deepEqual(parsePreflightArgs("main"), { scope: "range", ref: "main" });
  assert.deepEqual(parsePreflightArgs("range HEAD~1"), { scope: "range", ref: "HEAD~1" });
  assert.ok("error" in parsePreflightArgs("range"));
  assert.ok("error" in parsePreflightArgs("staged extra"));

  assert.deepEqual(preflightDiffSelector("worktree"), ["diff"]);
  assert.deepEqual(preflightDiffSelector("staged"), ["diff", "--cached"]);
  assert.deepEqual(preflightDiffSelector("range", "main"), ["diff", "main"]);
  assert.equal(preflightDiffSelector("range"), null);

  const snapshot = { head: "abc123", tree: "def456" };
  assert.deepEqual(preflightDiffSelector("worktree", undefined, snapshot), [
    "diff",
    "abc123",
    "def456",
  ]);
  assert.deepEqual(preflightDiffSelector("range", "main", snapshot), ["diff", "main", "def456"]);
  assert.deepEqual(preflightDiffSelector("staged", undefined, snapshot), ["diff", "--cached"]);
  assert.equal(preflightDiffSelector("range", "-p", snapshot), null);
  // An option-like ref would reach git diff as a flag (--output writes a file).
  assert.equal(preflightDiffSelector("range", "--output=/tmp/x"), null);
  assert.equal(preflightDiffSelector("range", "-p"), null);
});

test("extractAddedLines tracks line numbers and deleted files", () => {
  const diff = [
    "diff --git a/src/a.mjs b/src/a.mjs",
    "--- a/src/a.mjs",
    "+++ b/src/a.mjs",
    "@@ -4,1 +4,2 @@",
    "-const oldVal = 1;",
    "+const newVal = 2;",
    "+const nextVal = 3;",
    "diff --git a/src/gone.mjs b/src/gone.mjs",
    "--- a/src/gone.mjs",
    "+++ /dev/null",
    "@@ -1,1 +0,0 @@",
    "-export const removed = true;",
  ].join("\n");

  const { changedFiles, addedLines } = extractAddedLines(diff);
  assert.deepEqual(changedFiles, ["src/a.mjs", "src/gone.mjs"]);
  assert.deepEqual(addedLines, [
    { file: "src/a.mjs", line: 4, text: "const newVal = 2;" },
    { file: "src/a.mjs", line: 5, text: "const nextVal = 3;" },
  ]);
});

test("scanDebugMarkers finds leftover [DEBUG- markers in added lines", () => {
  const added = [
    { file: "src/a.mjs", line: 10, text: 'console.log("[DEBUG-auth] token", tok);' },
    { file: "src/a.mjs", line: 11, text: "const ok = true;" },
    { file: "src/b.mjs", line: 3, text: "// [DEBUG-perf] timing" },
  ];
  const findings = scanDebugMarkers(added);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].file, "src/a.mjs");
  assert.equal(findings[0].line, 10);
  assert.equal(findings[0].marker, "[DEBUG-auth]");
  assert.equal(findings[1].file, "src/b.mjs");
  assert.equal(findings[1].marker, "[DEBUG-perf]");
});

test("scanLoweredBar catches shortcuts and allows reasoned lint disables", () => {
  const added = [
    { file: "test/a.test.mjs", line: 2, text: 'test.skip("flaky", () => {});' },
    { file: "test/a.test.mjs", line: 5, text: 'it.only("focus", () => {});' },
    { file: "src/a.ts", line: 7, text: "// @ts-ignore" },
    { file: "src/a.ts", line: 9, text: "const x = 1; /* @ts-expect-error */" },
    { file: "src/a.ts", line: 12, text: "// eslint-disable-next-line no-console" },
    { file: "src/a.ts", line: 15, text: "// oxlint-disable-next-line no-explicit-any" },
    // Reasoned disables should NOT be flagged
    {
      file: "src/a.ts",
      line: 18,
      text: "// eslint-disable-next-line no-console -- CLI stdout output is required here",
    },
    {
      file: "src/a.ts",
      line: 21,
      text: "// oxlint-disable no-unused-vars -- kept for external API compatibility",
    },
    // String literal and markdown docs should NOT be flagged
    { file: "src/a.ts", line: 24, text: 'const msg = "do not add // @ts-ignore";' },
    { file: "README.md", line: 4, text: "Avoid `// @ts-ignore` and `test.skip(`." },
  ];

  const findings = scanLoweredBar(added);
  assert.deepEqual(
    findings.map((f) => [f.file, f.line, f.kind]),
    [
      ["test/a.test.mjs", 2, ".skip("],
      ["test/a.test.mjs", 5, ".only("],
      ["src/a.ts", 7, "@ts-ignore"],
      ["src/a.ts", 9, "@ts-expect-error"],
      ["src/a.ts", 12, "bare eslint-disable"],
      ["src/a.ts", 15, "bare oxlint-disable"],
    ],
  );
});

test("findAffectedTests finds directly changed tests and transitive test importers", async () => {
  const tree = {
    "src/core.mjs": "export function coreFn() { return 1; }\n",
    "src/mid.mjs":
      'import { coreFn } from "./core.mjs";\nexport function midFn() { return coreFn(); }\n',
    "test/mid.test.mjs": 'import { midFn } from "../src/mid.mjs";\nmidFn();\n',
    "test/direct.test.mjs": "export const ok = true;\n",
    "test/unrelated.test.mjs": "export const other = true;\n",
  };
  const importGraph = await buildImportGraph({
    files: Object.keys(tree),
    readFile: async (rel) => tree[rel] ?? null,
  });

  const affected = findAffectedTests(["src/core.mjs", "test/direct.test.mjs"], importGraph);
  assert.deepEqual(affected.direct, ["test/direct.test.mjs"]);
  assert.deepEqual(affected.imported, ["test/mid.test.mjs"]);
  assert.deepEqual(affected.all, ["test/direct.test.mjs", "test/mid.test.mjs"]);
});

test("runPreflight and formatPreflight return CLEAN on a healthy change and ATTENTION on issues", async () => {
  const tree = {
    "lib/a.mjs": "export function helperFn() { return 1; }\n",
    "lib/caller.mjs": 'import { helperFn } from "./a.mjs";\nhelperFn();\n',
    "lib/a.test.mjs": 'import { helperFn } from "./a.mjs";\nhelperFn();\n',
  };
  const importGraph = await buildImportGraph({
    files: Object.keys(tree),
    readFile: async (rel) => tree[rel] ?? null,
  });
  const grep = () => ["lib/a.mjs", "lib/caller.mjs", "lib/a.test.mjs"];

  const cleanDiff = [
    "diff --git a/lib/a.mjs b/lib/a.mjs",
    "--- a/lib/a.mjs",
    "+++ b/lib/a.mjs",
    "@@ -1,1 +1,1 @@ export function helperFn() {",
    "-export function helperFn() { return 1; }",
    "+export function helperFn() { return 2; }",
  ].join("\n");

  const clean = await runPreflight({ diff: cleanDiff, grep, importGraph, scope: "worktree" });
  assert.equal(clean.status, "clean");
  const cleanText = formatPreflight(clean);
  assert.match(cleanText, /^Preflight \(worktree\): CLEAN/m);
  assert.match(cleanText, /Affected tests: 1 \(lib\/a\.test\.mjs\)/);
  assert.match(cleanText, /Debug markers: none/);
  assert.match(cleanText, /Lowered-bar \/ shortcuts: none/);

  const dirtyDiff = [
    "diff --git a/lib/a.mjs b/lib/a.mjs",
    "--- a/lib/a.mjs",
    "+++ b/lib/a.mjs",
    "@@ -1,1 +1,3 @@",
    "+export function brandNew() {",
    '+  console.log("[DEBUG-tmp] hi");',
    "+  // @ts-ignore",
    "+}",
  ].join("\n");

  const dirty = await runPreflight({
    diff: dirtyDiff,
    grep: () => ["lib/a.mjs"],
    importGraph,
    scope: "staged",
  });
  assert.equal(dirty.status, "attention");
  assert.equal(dirty.debugMarkers.length, 1);
  assert.equal(dirty.loweredBar.length, 1);
  const dirtyText = formatPreflight(dirty);
  assert.match(dirtyText, /^Preflight \(staged\): ATTENTION/m);
  assert.match(
    dirtyText,
    /brandNew \(lib\/a\.mjs\): 0 caller file\(s\) outside the diff — no test mentions it/,
  );
  assert.match(dirtyText, /Debug markers: 1/);
  assert.match(dirtyText, /Lowered-bar \/ shortcuts: 1/);
});

test("runPreflight handles empty diff cleanly", async () => {
  const res = await runPreflight({ diff: "", scope: "worktree" });
  assert.equal(res.status, "clean");
  assert.equal(res.empty, true);
  assert.equal(formatPreflight(res), "Preflight (worktree): CLEAN\n- [ok] No changes to inspect.");
});

test("change_health tool and /preflight command work end-to-end on a real git repo", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "preflight-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const gitSync = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  gitSync("init", "-q");
  gitSync("config", "user.email", "t@t");
  gitSync("config", "user.name", "t");

  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "test"), { recursive: true });
  writeFileSync(
    path.join(dir, "src/math.mjs"),
    "export function computeSum(a, b) { return a + b; }\n",
  );
  writeFileSync(
    path.join(dir, "src/app.mjs"),
    'import { computeSum } from "./math.mjs";\nexport const total = computeSum(1, 2);\n',
  );
  writeFileSync(
    path.join(dir, "src/noise.mjs"),
    "// computeSum mentioned without importing math.mjs\n",
  );
  writeFileSync(
    path.join(dir, "test/app.test.mjs"),
    'import { total } from "../src/app.mjs";\nvoid total;\n',
  );
  gitSync("add", ".");
  gitSync("commit", "-qm", "init");

  // Unstaged worktree edit with a leftover debug marker
  writeFileSync(
    path.join(dir, "src/math.mjs"),
    [
      "export function computeSum(a, b) {",
      '  console.log("[DEBUG-math]", a, b);',
      "  return a + b + 1;",
      "}",
      "",
    ].join("\n"),
  );

  const tools = [];
  const commands = [];
  const exec = (cmd, args, opts = {}) =>
    new Promise((resolve) => {
      execFile(cmd, args, { encoding: "utf8", timeout: opts.timeout }, (err, stdout, stderr) => {
        let code = 0;
        if (err) code = typeof err.code === "number" ? err.code : 1;
        resolve({
          code,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      });
    });

  extension({
    registerTool: (def) => tools.push(def),
    registerCommand: (name, def) => commands.push({ name, ...def }),
    exec,
    on: () => {},
  });

  const changeHealth = tools.find((tool) => tool.name === "change_health");
  assert.ok(changeHealth);
  const res = await changeHealth.execute("call-1", {}, undefined, undefined, { cwd: dir });
  const text = res.content[0].text;
  assert.match(text, /^Preflight \(worktree\): ATTENTION/m);
  assert.match(text, /src\/app\.mjs/);
  assert.doesNotMatch(text, /src\/noise\.mjs/);
  assert.match(text, /Affected tests: 1 \(test\/app\.test\.mjs\)/);
  assert.match(text, /Debug markers: 1/);

  const preflightCmd = commands.find((c) => c.name === "preflight");
  assert.ok(preflightCmd);
  const notifications = [];
  await preflightCmd.handler("", {
    cwd: dir,
    ui: { notify: (msg, level) => notifications.push({ msg, level }) },
  });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].msg, /Preflight \(worktree\): ATTENTION/);
});

test("the default scope sees staged edits and new untracked files, not only unstaged ones", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "preflight-default-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gitSync = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  gitSync("init", "-q");
  gitSync("config", "user.email", "t@t");
  gitSync("config", "user.name", "t");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "test"), { recursive: true });
  writeFileSync(path.join(dir, "src/lib.mjs"), "export const lib = 1;\n");
  gitSync("add", ".");
  gitSync("commit", "-qm", "init");

  // A staged edit to a tracked file, and a brand-new test file nobody has added.
  writeFileSync(path.join(dir, "src/lib.mjs"), "export const lib = 2;\n");
  gitSync("add", "src/lib.mjs");
  writeFileSync(
    path.join(dir, "test/new.test.mjs"),
    'import { test } from "node:test";\ntest.only("focused", () => {}); // [DEBUG-new]\n',
  );

  const tools = [];
  const commands = [];
  const exec = (cmd, args, opts = {}) =>
    new Promise((resolve) => {
      execFile(cmd, args, { encoding: "utf8", timeout: opts.timeout }, (err, stdout, stderr) => {
        resolve({
          code: err ? 1 : 0,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      });
    });
  extension({
    registerTool: (def) => tools.push(def),
    registerCommand: (name, def) => commands.push({ name, ...def }),
    exec,
    on: () => {},
  });

  const changeHealth = tools.find((tool) => tool.name === "change_health");
  const res = await changeHealth.execute("call-1", {}, undefined, undefined, { cwd: dir });
  const text = res.content[0].text;
  assert.match(text, /^Preflight \(worktree\): ATTENTION/m);
  assert.match(text, /src\/lib\.mjs/);
  assert.match(text, /test\/new\.test\.mjs/);
  assert.match(text, /Debug markers: 1/);
  assert.match(text, /\.only\(/);

  // The check reads the repository; it must not stage the new file for its own purposes.
  assert.match(gitSync("status", "--porcelain", "-uall"), /^\?\? test\/new\.test\.mjs$/m);

  const notifications = [];
  await commands
    .find((c) => c.name === "preflight")
    .handler("", { cwd: dir, ui: { notify: (msg, level) => notifications.push({ msg, level }) } });
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].msg, /test\/new\.test\.mjs/);

  // Staged scope still means only what is staged.
  const staged = await changeHealth.execute("call-2", { scope: "staged" }, undefined, undefined, {
    cwd: dir,
  });
  assert.match(staged.content[0].text, /src\/lib\.mjs/);
  assert.doesNotMatch(staged.content[0].text, /test\/new\.test\.mjs/);
});

test("the default scope leaves gitignored files out", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "preflight-fresh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gitSync = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  gitSync("init", "-q");
  gitSync("config", "user.email", "t@t");
  gitSync("config", "user.name", "t");
  writeFileSync(path.join(dir, ".gitignore"), "ignored.test.mjs\n");
  gitSync("add", ".");
  gitSync("commit", "-qm", "init");
  writeFileSync(path.join(dir, "a.test.mjs"), 'test.only("x", () => {});\n');
  writeFileSync(path.join(dir, "ignored.test.mjs"), 'test.only("y", () => {});\n');

  const tools = [];
  const exec = (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, args, { encoding: "utf8" }, (err, stdout, stderr) => {
        resolve({ code: err ? 1 : 0, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
    });
  extension({
    registerTool: (def) => tools.push(def),
    registerCommand: () => {},
    exec,
    on: () => {},
  });

  const changeHealth = tools.find((tool) => tool.name === "change_health");
  const res = await changeHealth.execute("call-1", {}, undefined, undefined, { cwd: dir });
  const text = res.content[0].text;
  assert.match(text, /^Preflight \(worktree\): ATTENTION/m);
  assert.match(text, /a\.test\.mjs:1/);
  assert.doesNotMatch(text, /ignored\.test\.mjs/);
});
