import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  agentDirFor,
  auditPromptFiles,
  classifyInstructions,
  formatReport,
  splitInstructions,
} from "../prose-audit.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "prose-audit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent-home");
  mkdirSync(join(cwd, "docs"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(cwd, "docs", "real.md"), "# Real\n");
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "x", lint: "y" } }));
  return { root, cwd, agentDir };
}

const texts = (units) => units.map((u) => [u.line, u.text]);

test("splitInstructions yields list items and sentences with their starting line", () => {
  const md = [
    "---",
    "name: demo",
    "description: skipped frontmatter",
    "---",
    "# Heading is not an instruction",
    "",
    "Always write tests first. Never skip the red step.",
    "",
    "- Run the suite before you push",
    "  and read the failures.",
    "- Keep diffs small and focused.",
    "",
    "```sh",
    "npm run not-an-instruction",
    "```",
    "| table | row |",
    "Use e.g. a fixture. Then refactor the code.",
  ].join("\n");
  assert.deepEqual(texts(splitInstructions(md)), [
    [7, "Always write tests first."],
    [7, "Never skip the red step."],
    [9, "Run the suite before you push and read the failures."],
    [11, "Keep diffs small and focused."],
    [17, "Use e.g. a fixture."],
    [17, "Then refactor the code."],
  ]);
});

test("splitInstructions treats CRLF the same and ignores fragments under three words", () => {
  const units = splitInstructions("- See below.\r\n- Prefer small pull requests always.\r\n");
  assert.deepEqual(texts(units), [[2, "Prefer small pull requests always."]]);
});

const project = (cwd, extra = {}) => ({
  cwd,
  scope: "project",
  dir: cwd,
  exists: async (p) => p.startsWith(cwd) && p.endsWith("real.md"),
  scripts: new Set(["test", "lint"]),
  ...extra,
});

const classify = async (text, ctx, seen = new Map()) =>
  (await classifyInstructions([{ line: 3, text }], { file: "AGENTS.md", ...ctx }, seen))[0];

test("dead: a repeated instruction is flagged against its first occurrence", async () => {
  const seen = new Map();
  const ctx = project("/p");
  const first = await classify("Keep diffs small and focused.", ctx, seen);
  const second = await classify("keep diffs small, and focused", ctx, seen);
  assert.equal(first.group, "keep");
  assert.equal(second.group, "dead");
  assert.match(second.reason, /duplicates AGENTS\.md:3/);
});

test("dead: a backticked path that no longer exists", async () => {
  const ctx = project("/p");
  const [dead] = await classifyInstructions(
    [{ line: 4, text: "See `docs/gone.md` for the details." }],
    { file: "/p/AGENTS.md", ...ctx },
    new Map(),
  );
  assert.equal(dead.group, "dead");
  assert.match(dead.reason, /`docs\/gone\.md` does not exist/);
});

test("dead: only checks concrete relative paths, never globs, urls, placeholders or output dirs", async () => {
  const ctx = { file: "/p/AGENTS.md", ...project("/p") };
  const ok = [
    "Edit `docs/real.md` when behaviour changes.",
    "Packages live in `packages/<name>/` as a rule.",
    "Match `src/**/*.ts` when you grep.",
    "Fetch `https://example.com/a.json` for fixtures.",
    "Coverage lands in `coverage/lcov.info` after a run.",
    "Use the `read/write` tools for normal edits.",
    "Each package has its own `index.ts` entrypoint file.",
    "Add the `.mjs` suffix to plain modules always.",
    "Create a `SKILL.md` in every skill directory.",
    "Settings live in `~/.pi/agent/settings.json` for users.",
  ];
  const out = await classifyInstructions(
    ok.map((text, i) => ({ line: i + 1, text })),
    ctx,
    new Map(),
  );
  assert.deepEqual(
    out.map((f) => f.group),
    ok.map(() => "keep"),
  );
});

test("dead: npm run script missing from package.json, project files only", async () => {
  const stale = await classify("Run `npm run build` before you push.", project("/p"));
  assert.equal(stale.group, "dead");
  assert.match(stale.reason, /npm run build.*package\.json/);
  const live = await classify("Run `npm run lint` when you finish.", project("/p"));
  assert.notEqual(live.group, "dead");
  const user = await classify("Run `npm run build` when a project has it.", {
    ...project("/p"),
    scope: "user",
  });
  assert.equal(user.group, "keep");
});

test("enforceable: each mechanical pattern names the check that could replace it", async () => {
  const cases = [
    ["Never use `console.log` in library code.", /lint/i],
    ["Indent with two spaces and keep lines under 100 columns.", /formatter|linter/i],
    ["Files must stay under 1000 lines.", /check script|test/i],
    ["Run the tests before pushing.", /hook|CI/i],
    ["Use Conventional Commits for every message.", /commit-msg|commitlint/i],
    ["Every tool must declare annotations and be listed in the registry.", /test/i],
    ["Use camelCase for variables.", /linter|formatter/i],
  ];
  for (const [text, reason] of cases) {
    const found = await classify(text, project("/p"));
    assert.equal(found.group, "enforceable", text);
    assert.match(found.reason, reason, text);
  }
});

test("keep: judgement guidance stays prose, and dead beats enforceable", async () => {
  const judged = await classify("Explain the why when a decision is not obvious.", project("/p"));
  assert.equal(judged.group, "keep");
  assert.match(judged.reason, /judgement/i);
  const both = await classify("Never use `eval`; run `npm run missing` first.", project("/p"));
  assert.equal(both.group, "dead");
});

function options(h, over = {}) {
  return {
    cwd: h.cwd,
    contextFiles: [
      { path: join(h.agentDir, "AGENTS.md"), content: "ignored: disk is read" },
      { path: join(h.cwd, "AGENTS.md"), content: "ignored" },
    ],
    skills: [{ name: "demo", filePath: join(h.cwd, ".agents", "skills", "demo", "SKILL.md") }],
    ...over,
  };
}

function populate(h) {
  writeFileSync(
    join(h.agentDir, "AGENTS.md"),
    "- Keep diffs small and focused.\n- Explain the why behind a decision.\n",
  );
  writeFileSync(
    join(h.cwd, "AGENTS.md"),
    "- Keep diffs small and focused.\n- Run `npm run build` before pushing.\n- Never use `console.log` here.\n",
  );
  mkdirSync(join(h.cwd, ".agents", "skills", "demo"), { recursive: true });
  writeFileSync(
    join(h.cwd, ".agents", "skills", "demo", "SKILL.md"),
    "---\nname: demo\ndescription: Demo skill\n---\nRead `references/gone.md` first.\n",
  );
}

test("auditPromptFiles scans what pi loaded: user-level, project and skill files with scope", async (t) => {
  const h = fixture(t);
  populate(h);
  const result = await auditPromptFiles(options(h), { agentDir: h.agentDir });
  assert.equal(result.error, undefined);
  assert.deepEqual(
    result.files.map((f) => [f.kind, f.scope]),
    [
      ["context", "user"],
      ["context", "project"],
      ["skill", "project"],
    ],
  );
  const by = (group) =>
    result.findings.filter((f) => f.group === group).map((f) => [f.file, f.line]);
  assert.deepEqual(by("dead"), [
    [join(h.cwd, "AGENTS.md"), 1],
    [join(h.cwd, "AGENTS.md"), 2],
    [join(h.cwd, ".agents", "skills", "demo", "SKILL.md"), 5],
  ]);
  assert.deepEqual(by("enforceable"), [[join(h.cwd, "AGENTS.md"), 3]]);
  assert.deepEqual(by("keep"), [
    [join(h.agentDir, "AGENTS.md"), 1],
    [join(h.agentDir, "AGENTS.md"), 2],
  ]);
  assert.deepEqual(result.unreadable, []);
});

test("auditPromptFiles fails closed when pi options or the file list are missing", async (t) => {
  const h = fixture(t);
  const reads = [];
  const deps = { agentDir: h.agentDir, readFile: async (p) => (reads.push(p), "x y z") };
  for (const bad of [
    undefined,
    null,
    "nope",
    {},
    { cwd: h.cwd },
    { contextFiles: [], skills: "x" },
  ]) {
    const result = await auditPromptFiles(bad, deps);
    assert.match(result.error, /contextFiles|skills|getSystemPromptOptions/);
    assert.deepEqual(result.files, []);
    assert.deepEqual(result.findings, []);
  }
  assert.deepEqual(reads, [], "nothing is read after a failed lookup");
});

test("auditPromptFiles reports an unreadable file instead of skipping it", async (t) => {
  const h = fixture(t);
  populate(h);
  rmSync(join(h.cwd, "AGENTS.md"));
  const result = await auditPromptFiles(options(h), { agentDir: h.agentDir });
  assert.equal(result.unreadable.length, 1);
  assert.equal(result.unreadable[0].file, join(h.cwd, "AGENTS.md"));
  assert.match(result.unreadable[0].reason, /ENOENT/);
  assert.match(formatReport(result, { cwd: h.cwd }), /Unreadable \(1\)/);
});

test("auditPromptFiles refuses relative paths, non-markdown files and credential-like names", async (t) => {
  const h = fixture(t);
  writeFileSync(join(h.agentDir, "auth.json"), '{"secret":"do not read"}');
  writeFileSync(join(h.agentDir, "secrets.md"), "- Never read this credential file.\n");
  const reads = [];
  const result = await auditPromptFiles(
    options(h, {
      contextFiles: [
        { path: "AGENTS.md", content: "" },
        { path: join(h.agentDir, "auth.json"), content: "" },
        { path: join(h.agentDir, "secrets.md"), content: "" },
      ],
      skills: [],
    }),
    { agentDir: h.agentDir, readFile: async (p) => (reads.push(p), "") },
  );
  assert.deepEqual(
    reads.filter((file) => !file.endsWith("package.json")),
    [],
    "refused files are never opened",
  );
  assert.equal(result.refused.length, 3);
  assert.match(result.refused[0].reason, /not an absolute path/);
  assert.match(result.refused[1].reason, /not a markdown/);
  assert.match(result.refused[2].reason, /credential/);
  assert.deepEqual(result.findings, []);
});

test("auditPromptFiles never writes: every file and directory is unchanged", async (t) => {
  const h = fixture(t);
  populate(h);
  const snapshot = (dir) => {
    const out = [];
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const full = join(entry.parentPath, entry.name);
      const info = statSync(full);
      out.push([full, info.mtimeMs, entry.isFile() ? readFileSync(full, "utf8") : null]);
    }
    return out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  };
  const before = snapshot(h.root);
  await auditPromptFiles(options(h), { agentDir: h.agentDir });
  assert.deepEqual(snapshot(h.root), before);
});

test("formatReport groups findings by file and line with a reason", async (t) => {
  const h = fixture(t);
  populate(h);
  const result = await auditPromptFiles(options(h), { agentDir: h.agentDir });
  const report = formatReport(result, { cwd: h.cwd });
  assert.match(report, /^prose-audit \(report only, nothing was edited\)/);
  assert.match(report, /Dead \(3\)/);
  assert.match(report, /Enforceable \(1\)/);
  assert.match(report, /Keep as prose \(2\)/);
  assert.match(report, /AGENTS\.md:2 .*npm run build/);
  assert.match(report, /Keep as prose \(2\) .*judgement/);
  assert.match(report, /agent-home\/AGENTS\.md:1 "Keep diffs small and focused\."/);
  assert.ok(report.indexOf("Dead (3)") < report.indexOf("Enforceable (1)"));
  assert.ok(report.indexOf("Enforceable (1)") < report.indexOf("Keep as prose (2)"));
  assert.match(
    formatReport({ error: "boom", files: [], findings: [] }, { cwd: h.cwd }),
    /^prose-audit: boom/,
  );
});

test("agentDirFor follows PI_CODING_AGENT_DIR the way pi does, else ~/.pi/agent", () => {
  assert.equal(agentDirFor({ PI_CODING_AGENT_DIR: "/custom/agent" }), "/custom/agent");
  assert.equal(
    agentDirFor({ PI_CODING_AGENT_DIR: "~/profiles/a" }),
    join(homedir(), "profiles", "a"),
  );
  assert.equal(agentDirFor({}), join(homedir(), ".pi", "agent"));
  assert.equal(agentDirFor({ PI_CODING_AGENT_DIR: "" }), join(homedir(), ".pi", "agent"));
});

test("dead: a backticked single-segment directory that no longer exists", async () => {
  const gone = await classify("Put the guides in `guides/` for reviewers.", project("/p"));
  assert.equal(gone.group, "dead");
  assert.match(gone.reason, /`guides\/` does not exist/);
});

test("keep: a backticked single-segment directory that exists, and plain words", async () => {
  const ctx = project("/p", { exists: async (p) => p === "/p/docs" || p === "/p/docs/" });
  const there = await classify("Put the guides in `docs/` for reviewers.", ctx);
  assert.equal(there.group, "keep");
  for (const text of [
    "Choose `and/or` wording carefully here.",
    "Write `docs` in plain prose only.",
  ]) {
    assert.equal((await classify(text, project("/p"))).group, "keep", text);
  }
});

test("agentDirFor expands a lone ~ and a Windows ~\\ prefix in PI_CODING_AGENT_DIR", () => {
  assert.equal(agentDirFor({ PI_CODING_AGENT_DIR: "~" }), homedir());
  assert.equal(
    agentDirFor({ PI_CODING_AGENT_DIR: "~\\profiles\\a" }),
    join(homedir(), "profiles\\a"),
  );
});
