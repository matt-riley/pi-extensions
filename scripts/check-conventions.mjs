#!/usr/bin/env node
// Repository invariants, checked from syntax rather than matching import text.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { parseFrontmatter } from "../packages/skill-select/library.mjs";

// TypeScript's bundled/native line (v7+) ships no compiler API at the package
// root — only a version shim and `typescript/unstable/*`. Parsing imports below
// needs `createSourceFile`, so say why instead of failing inside the first
// parse with "Cannot read properties of undefined (reading 'Latest')".
if (typeof ts?.createSourceFile !== "function" || ts.ScriptTarget === undefined) {
  throw new Error(
    `check-conventions needs the TypeScript 5 compiler API, and the installed ` +
      `typescript (${ts?.version ?? "unknown"}) does not expose it. Keep typescript on v5 until this ` +
      "checker moves to typescript/unstable/*.",
  );
}

const HOST_EXPORTS = {
  "@earendil-works/pi-coding-agent": {
    "packages/subagents/index.ts": ["getAgentDir", "parseFrontmatter"],
    "packages/subagents/spawn.mjs": [
      "createAgentSession",
      "DefaultResourceLoader",
      "SessionManager",
      "getAgentDir",
    ],
    "packages/plan-mode/index.ts": ["getAgentDir"],
    "packages/doctor/index.ts": ["VERSION", "getAgentDir", "parseFrontmatter"],
  },
  "@earendil-works/pi-tui": {
    "packages/decision-rows/index.ts": ["truncateToWidth"],
    "packages/footer/index.ts": ["truncateToWidth", "visibleWidth"],
    "packages/toasts/index.ts": ["truncateToWidth", "visibleWidth"],
    "packages/jobs/index.ts": ["ScrollView", "matchesKey", "truncateToWidth"],
    "packages/workbench/index.ts": [
      "Input",
      "SelectList",
      "ScrollView",
      "matchesKey",
      "truncateToWidth",
    ],
  },
};

export function runtimeImports(source, filename) {
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const imports = [];
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly && !node.importClause?.isTypeOnly) {
        const bindings = node.importClause?.namedBindings ?? node.exportClause;
        const elements =
          (bindings && ts.isNamedImports(bindings)) || (bindings && ts.isNamedExports(bindings))
            ? bindings.elements
            : null;
        const names = elements
          ?.filter((item) => !item.isTypeOnly)
          .map((item) => (item.propertyName ?? item.name).text);
        if (!elements || elements.length === 0 || names.length || node.importClause?.name) {
          imports.push({
            specifier: node.moduleSpecifier.text,
            names: node.importClause?.name ? ["default", ...(names ?? [])] : names,
          });
        }
      }
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const arg = node.arguments[0];
      imports.push({
        specifier: arg && ts.isStringLiteralLike(arg) ? arg.text : null,
        names: null,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return imports;
}

export function checkConventions(root) {
  const errors = [];
  const readJson = (file) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    } catch {
      errors.push(`${file}: missing or invalid JSON`);
      return {};
    }
  };
  const manifest = readJson("package.json");
  const entries = manifest.pi?.extensions;
  if (!Array.isArray(entries)) errors.push("package.json: pi.extensions must be an array");
  const registered = Array.isArray(entries) ? entries : [];
  if (new Set(registered).size !== registered.length)
    errors.push("package.json: duplicate extension registration");
  const packageDirs = fs
    .readdirSync(path.join(root, "packages"), { withFileTypes: true })
    .filter((item) => item.isDirectory());
  const expected = new Set(packageDirs.map((item) => `./packages/${item.name}/index.ts`));
  for (const entry of registered)
    if (!expected.has(entry)) errors.push(`Unknown extension registration: ${entry}`);
  for (const dir of packageDirs) {
    const base = `packages/${dir.name}`;
    if (!registered.includes(`./${base}/index.ts`))
      errors.push(`${base}: missing root registration`);
    for (const file of ["index.ts", "README.md"])
      if (!fs.existsSync(path.join(root, base, file))) errors.push(`${base}/${file}: missing`);
    const metadata = readJson(`${base}/package.json`);
    for (const field of ["name", "description"])
      if (typeof metadata[field] !== "string" || !metadata[field].trim())
        errors.push(`${base}/package.json: missing ${field}`);
    if (Object.hasOwn(metadata, "pi"))
      errors.push(
        `${base}/package.json: per-package pi registration is forbidden — register it only in the root package.json pi.extensions, or pi may load the extension twice`,
      );
    checkDependencies(metadata, `${base}/package.json`);
  }
  checkDependencies(manifest, "package.json");
  function checkDependencies(metadata, file) {
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      if (Object.keys(metadata[field] ?? {}).length)
        errors.push(`${file}: ${field} violates zero runtime dependencies`);
    }
  }
  for (const dir of ["packages", "shared"]) {
    if (!fs.existsSync(path.join(root, dir))) continue;
    for (const file of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      if (
        !/\.(?:ts|mjs)$/.test(file) ||
        file.endsWith(".d.ts") ||
        file.split(path.sep).includes("test")
      )
        continue;
      const relative = `${dir}/${file.split(path.sep).join("/")}`;
      for (const entry of runtimeImports(
        fs.readFileSync(path.join(root, relative), "utf8"),
        relative,
      )) {
        const specifier = entry.specifier;
        if (
          specifier?.startsWith("node:") ||
          specifier?.startsWith("./") ||
          specifier?.startsWith("../") ||
          specifier === "typebox"
        )
          continue;
        const allowed = HOST_EXPORTS[specifier]?.[relative];
        if (entry.names?.length && allowed && entry.names.every((name) => allowed.includes(name)))
          continue;
        errors.push(
          `${relative}: unapproved runtime import ${specifier ?? "<computed>"} — runtime code may import node:, relative paths and typebox; for an export pi itself supplies, add the export to HOST_EXPORTS in scripts/check-conventions.mjs, otherwise make the import type-only`,
        );
      }
    }
  }
  return errors;
}

// Text files only: a binary that happens to hold a control byte is not a bug,
// and a stray byte inside a PNG is not a check that compares nothing.
const TEXT_FILE = /\.(?:ts|mjs|js|json|md|yml|yaml|toml|sh|txt)$/i;
const ALLOWED_CONTROL = "\n\t\r";

/**
 * Control bytes in text: a `\b` written through a template literal arrives as
 * a real backspace (0x08), so the regex that wanted a word boundary silently
 * required a backspace character instead — it matches nothing, and a check
 * that matches nothing still reports success. The same channel eats \u0000,
 * \f and \v. Cheap to look for, and the failure it prevents is invisible.
 */
export function controlByteErrors(root) {
  const errors = [];
  const skip = new Set(["node_modules", ".git", "coverage", "dist"]);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || !TEXT_FILE.test(entry.name)) continue;
      let text;
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      const bad = [...text].find(
        (character) => character.charCodeAt(0) < 32 && !ALLOWED_CONTROL.includes(character),
      );
      if (bad !== undefined) {
        const code = bad.charCodeAt(0).toString(16).padStart(2, "0");
        errors.push(
          `${path.relative(root, full)}: control byte 0x${code} — a stray backspace from a template literal makes a regex match nothing`,
        );
      }
    }
  };
  walk(root);
  return errors;
}

// A helper that already lives in shared/ gets re-typed into the next package
// instead of imported, and then drifts: five copies of usableNumber disagreed
// about a blank string, and three copies of the off-flag list could disagree
// about what "off" means. shared/ is the one home, and this keeps it that way.
const SHARED_HELPERS = [
  {
    pattern: /\bfunction\s+usableNumber\s*\(/,
    what: "a local usableNumber",
    home: "shared/systemone.mjs",
  },
  {
    pattern: /\[\s*"0"\s*,\s*"false"\s*,\s*"off"\s*,\s*"no"\s*\]/,
    what: "a local off-flag list",
    home: "shared/env-flag.mjs",
  },
  {
    // affected, architecture, code-search and docs-drift each carried this
    // adapter; the timeout and the "an absent stream is empty text" rule must
    // not drift again.
    pattern: /timeout:\s*opts\?\.timeout\s*\?\?\s*10_000/,
    what: "a local pi.exec adapter",
    home: "shared/exec.mjs",
  },
];

/** A harness that runs pi must pin all four, or it reads and writes the user's config. */
const HARNESS_ISOLATION = [
  "HOME",
  "XDG_CONFIG_HOME",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
];

const FUNCTION_LIKE = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
]);

/**
 * A script that exports something can be imported by a test, so importing it
 * must not run the command: a `process.argv` read at module scope starts the CLI
 * as a side effect. Guard the entry point on `import.meta.url`, the shape every
 * guarded script here already uses. Run-only scripts (no exports) are exempt —
 * nothing imports them by contract.
 *
 * Parsing, not a text search, is what keeps a template literal that mentions
 * `process.argv` (the smoke fixture contains one) out of the finding.
 */
export function scriptEntryErrors(root) {
  const errors = [];
  const dir = path.join(root, "scripts");
  if (!fs.existsSync(dir)) return errors;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".mjs") || entry.name.endsWith(".test.mjs"))
      continue;
    const relative = `scripts/${entry.name}`;
    const tree = ts.createSourceFile(
      relative,
      fs.readFileSync(path.join(dir, entry.name), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const exported = tree.statements.some(
      (node) =>
        ts.isExportAssignment(node) ||
        ts.isExportDeclaration(node) ||
        (ts.canHaveModifiers(node) &&
          ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)),
    );
    if (!exported) continue;
    /** Is this node inside the entry-point `if`? */
    const guarded = (node) => {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (ts.isIfStatement(parent) && parent.expression.getText(tree).includes("import.meta.url"))
          return true;
        if (parent === tree) break;
      }
      return false;
    };
    let unguarded = false;
    const visit = (node) => {
      if (FUNCTION_LIKE.has(node.kind)) return; // argv inside a function is not run on import
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "process" &&
        node.name.text === "argv" &&
        !guarded(node)
      )
        unguarded = true;
      ts.forEachChild(node, visit);
    };
    visit(tree);
    if (unguarded)
      errors.push(
        `${relative}: exports a function but reads process.argv at module scope; guard the entry point on import.meta.url`,
      );
  }
  return errors;
}

/**
 * A real-terminal harness runs pi against a throwaway HOME and agent directory.
 * Drop one of those variables from the launch and the run silently reaches the
 * user's own `~/.pi`, which `.pi/verify/SKILL.md` says never happens. Only
 * string literals are read, so prose in a comment cannot satisfy the rule, and
 * a script that starts no tmux session is outside it.
 */
export function harnessIsolationErrors(root) {
  const dir = path.join(root, ".pi", "verify");
  if (!fs.existsSync(dir)) return [];
  const errors = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".mjs")) continue;
    const relative = `.pi/verify/${entry.name}`;
    const tree = ts.createSourceFile(
      relative,
      fs.readFileSync(path.join(dir, entry.name), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const literals = [];
    const visit = (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
        literals.push(node.text);
      else if (ts.isTemplateExpression(node)) {
        literals.push(node.head.text);
        for (const span of node.templateSpans) literals.push(span.literal.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    if (!literals.some((text) => text.includes("new-session"))) continue; // launches no pi
    for (const variable of HARNESS_ISOLATION)
      if (!literals.some((text) => text.trimStart().startsWith(`${variable}=`)))
        errors.push(
          `${relative}: starts a tmux session without ${variable}=, so the run can reach the user's own config`,
        );
  }
  return errors;
}

/** Copies of a shared helper in packages/, found by definition rather than by name. */
export function sharedHelperErrors(root) {
  const errors = [];
  const packages = path.join(root, "packages");
  if (!fs.existsSync(packages)) return errors;
  for (const file of fs.readdirSync(packages, { recursive: true })) {
    if (!/\.(?:ts|mjs)$/.test(file) || file.endsWith(".d.ts")) continue;
    const relative = `packages/${file.split(path.sep).join("/")}`;
    // A test may stub a helper to prove the caller handles it; the drift this
    // guards against is in runtime code.
    if (relative.split("/").includes("test")) continue;
    const text = fs.readFileSync(path.join(root, relative), "utf8");
    for (const { pattern, what, home } of SHARED_HELPERS) {
      if (pattern.test(text)) errors.push(`${relative}: ${what} belongs in ${home}`);
    }
  }
  return errors;
}

// A file past 1000 lines stops being reviewable, and the two that already are
// must not be joined by a third: the split is a chore, so the next one should
// cost a decision rather than appear inside a feature diff. Everything past 800
// is printed on every run, so growth is visible before it becomes that chore.
const FILE_SIZE_LIMIT = 1000;
const FILE_SIZE_WATCH = 800;
// Recorded when the rule landed. An entry that fits under the limit again must
// be removed, so the list can only shrink; it is empty because both files that
// were over it have been split. Leaving it empty is the point: a new offender is
// a decision, not a line added here to silence the gate.
const FILE_SIZE_BASELINE = new Set();

const lineCount = (text) => text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

/** Files too long to review, plus the watch list that makes growth visible. */
export function fileSizeReport(root, baseline = FILE_SIZE_BASELINE) {
  const errors = [];
  const watch = [];
  for (const dir of ["packages", "shared"]) {
    if (!fs.existsSync(path.join(root, dir))) continue;
    for (const file of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      if (!/\.(?:ts|mjs)$/.test(file) || file.endsWith(".d.ts")) continue;
      const relative = `${dir}/${file.split(path.sep).join("/")}`;
      // A test file accumulates cases by design; the rule is about reading code.
      if (relative.split("/").includes("test")) continue;
      const lines = lineCount(fs.readFileSync(path.join(root, relative), "utf8"));
      if (lines > FILE_SIZE_LIMIT && !baseline.has(relative))
        errors.push(
          `${relative}: ${lines} lines is past the ${FILE_SIZE_LIMIT}-line limit — split it`,
        );
      if (lines <= FILE_SIZE_LIMIT && baseline.has(relative))
        errors.push(`${relative}: now ${lines} lines, so remove it from FILE_SIZE_BASELINE`);
      if (lines > FILE_SIZE_WATCH) watch.push({ relative, lines });
    }
  }
  watch.sort((left, right) => right.lines - left.lines);
  return { errors, watch };
}

// Essential prompt dependencies belong to this checkout, not a personal
// library that may be empty locally or absent on a clean runner.
const SKILL_REFERENCE = /\bthe (?:`([a-z0-9][a-z0-9-]*)`|([a-z0-9]+(?:-[a-z0-9]+)+)) skill\b/gi;

function ownedSkillNames(dirs) {
  const names = new Set();
  const visited = new Set();
  const walk = (dir) => {
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);
    for (const entry of fs.readdirSync(real, { withFileTypes: true })) {
      if (["node_modules", ".git", "archived", "fixtures"].includes(entry.name.toLowerCase()))
        continue;
      const full = path.join(real, entry.name);
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (fs.statSync(full, { throwIfNoEntry: false })?.isDirectory()) walk(full);
      } else if (/^skill\.md$/i.test(entry.name)) {
        const { name, description } = parseFrontmatter(fs.readFileSync(full, "utf8"));
        if (name && description) names.add(name);
      }
    }
  };
  for (const dir of dirs) walk(dir);
  return names;
}

/** @returns {string[]} */
export function checkSkillReferences(root) {
  const promptDir = path.join(root, "prompts");
  if (!fs.existsSync(promptDir)) return [];
  const owned = ownedSkillNames([path.join(root, ".agents", "skills")]);
  const errors = [];
  for (const file of fs
    .readdirSync(promptDir)
    .filter((name) => name.endsWith(".md"))
    .sort()) {
    const text = fs.readFileSync(path.join(promptDir, file), "utf8");
    for (const match of text.matchAll(SKILL_REFERENCE)) {
      const name = match[1] ?? match[2];
      if (!owned.has(name))
        errors.push(
          `prompts/${file}: references the "${name}" skill, which is not valid in .agents/skills`,
        );
    }
  }
  return errors;
}

// Agent-facing docs steer by pointing: "see this file", "run that script". A
// pointer to a file that moved or never existed sends the agent hunting, and no
// other gate reads markdown. Package READMEs and prompts describe the user's
// project (`.pi/runs/`, `scripts/test.sh`), not this checkout, so they are out
// of scope; these are the docs written for an agent working on this repo.
const AGENT_DOC_DIRS = ["docs", ".agents/skills", ".pi/verify", "specs"];
const REPO_PATH =
  /^(?:\.\/)?(?:(?:packages|shared|scripts|docs|specs|types|prompts|\.pi|\.agents|\.github)\/\S*|(?:package|tsconfig|knip)\.json|\.(?:oxlint|oxfmt|fallow)rc\.json|deadwood\.toml|mise\.toml|README\.md|AGENTS\.md)$/;
// Files a feature writes in the user's project at run time, named in a doc as
// what to look for. They are never in this checkout.
const RUNTIME_PATHS = new Set([".pi/PLAN.md"]);

function agentDocs(root) {
  const docs = fs.existsSync(path.join(root, "AGENTS.md")) ? ["AGENTS.md"] : [];
  for (const dir of AGENT_DOC_DIRS) {
    if (!fs.existsSync(path.join(root, dir))) continue;
    for (const file of fs.readdirSync(path.join(root, dir), { recursive: true }))
      if (file.endsWith(".md")) docs.push(`${dir}/${file.split(path.sep).join("/")}`);
  }
  return docs.sort();
}

/** Repo paths and `npm run` scripts named in agent docs must exist. */
export function docReferenceErrors(root) {
  const errors = [];
  let scripts = {};
  try {
    scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {};
  } catch {
    // checkConventions reports a missing or invalid package.json.
  }
  const missing = (doc, kind, ref) =>
    `${doc}: ${kind} ${ref}, which does not exist — fix the path or drop the pointer`;
  for (const doc of agentDocs(root)) {
    const text = fs.readFileSync(path.join(root, doc), "utf8");
    for (const [, code] of text.matchAll(/`([^`\n]+)`/g)) {
      for (const [, name] of code.matchAll(/\bnpm run ([\w:-]+)/g))
        if (!Object.hasOwn(scripts, name))
          errors.push(
            `${doc}: names npm run ${name}, which is not a package.json script — fix the name or drop the pointer`,
          );
      const ref = code.replace(/:\d+(?::\d+)?$/, "");
      if (!REPO_PATH.test(ref) || /[<>*{}$|]/.test(ref) || RUNTIME_PATHS.has(ref)) continue;
      if (!fs.existsSync(path.join(root, ref))) errors.push(missing(doc, "names", ref));
    }
    for (const [, target] of text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z][a-z+.-]*:/i.test(target)) continue; // a URL, not a file
      if (!fs.existsSync(path.resolve(root, path.dirname(doc), target)))
        errors.push(missing(doc, "links to", target));
    }
  }
  return errors;
}

/** Runtime sources in packages/ and shared/: the code pi loads, not its tests. */
function runtimeSources(root) {
  const files = [];
  for (const dir of ["packages", "shared"]) {
    if (!fs.existsSync(path.join(root, dir))) continue;
    for (const file of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      if (!/\.(?:ts|mjs)$/.test(file) || file.endsWith(".d.ts")) continue;
      if (file.split(path.sep).includes("test") || file.endsWith(".test.mjs")) continue;
      files.push(dir + "/" + file.split(path.sep).join("/"));
    }
  }
  return files.sort();
}

const parse = (root, relative) =>
  ts.createSourceFile(
    relative,
    fs.readFileSync(path.join(root, relative), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
const lineOf = (tree, node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
const unwrap = (node) => (ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node);
const hasProperty = (object, name) =>
  object.properties.some((property) => property.name && property.name.getText() === name);

/** What a handler hands back to pi: its return values, not those of functions inside it. */
function handlerResults(handler) {
  if (!ts.isBlock(handler.body)) return [unwrap(handler.body)];
  const results = [];
  const visit = (node) => {
    if (FUNCTION_LIKE.has(node.kind)) return;
    if (ts.isReturnStatement(node) && node.expression) results.push(unwrap(node.expression));
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(handler.body, visit);
  return results;
}

const HOST_API = {
  systemPrompt:
    "before_agent_start returns systemPrompt, which replaces pi's whole system prompt — push a section to event.systemPromptOptions.sections instead",
  deliverAs:
    'sendUserMessage without deliverAs throws while pi is busy — pass { deliverAs: "followUp" }',
  notify:
    "ui.notify takes (title, level) and has no message slot — flatten the text into the title",
};

/**
 * Three pi host traps that tsc cannot see in the plain .mjs modules: a
 * before_agent_start handler that returns systemPrompt wipes every other
 * extension's prompt text; sendUserMessage throws while pi is busy unless it
 * says how to deliver; and notify drops any third argument without a word.
 */
export function hostApiErrors(root) {
  const errors = [];
  for (const relative of runtimeSources(root)) {
    const tree = parse(root, relative);
    const report = (node, message) =>
      errors.push(relative + ":" + lineOf(tree, node) + ": " + message);
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const [first, second] = node.arguments;
        if (
          method === "on" &&
          first &&
          ts.isStringLiteralLike(first) &&
          first.text === "before_agent_start" &&
          second &&
          (ts.isArrowFunction(second) || ts.isFunctionExpression(second))
        ) {
          for (const result of handlerResults(second))
            if (ts.isObjectLiteralExpression(result) && hasProperty(result, "systemPrompt"))
              report(result, HOST_API.systemPrompt);
        }
        // A variable holding the options cannot be read here; an inline object can.
        if (
          method === "sendUserMessage" &&
          (!second || (ts.isObjectLiteralExpression(second) && !hasProperty(second, "deliverAs")))
        )
          report(node, HOST_API.deliverAs);
        const owner = node.expression.expression;
        const onUi =
          (ts.isIdentifier(owner) && owner.text === "ui") ||
          (ts.isPropertyAccessExpression(owner) && owner.name.text === "ui");
        if (method === "notify" && onUi && node.arguments.length > 2) report(node, HOST_API.notify);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return errors;
}

/** Test files, wherever they live: *.test.mjs and anything under a test/ directory. */
function testSources(root) {
  const files = [];
  for (const dir of ["packages", "shared", "scripts"]) {
    if (!fs.existsSync(path.join(root, dir))) continue;
    for (const file of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      const parts = file.split(path.sep);
      if (!file.endsWith(".mjs") || parts.includes("node_modules")) continue;
      if (parts.includes("test") || file.endsWith(".test.mjs"))
        files.push(dir + "/" + parts.join("/"));
    }
  }
  return files.sort();
}

const stringLiterals = (tree) => {
  const literals = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      literals.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      literals.push(node.head.text);
      for (const span of node.templateSpans) literals.push(span.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return literals;
};

/**
 * A fixture commit on a machine with commit.gpgsign=true calls the signer, which
 * fails or prompts. Only files that import child_process can run git; a
 * command string handed to a policy under test is data.
 */
export function gitSigningErrors(root) {
  const errors = [];
  for (const relative of testSources(root)) {
    const tree = parse(root, relative);
    const runsProcesses = tree.statements.some(
      (node) =>
        ts.isImportDeclaration(node) &&
        ["node:child_process", "child_process"].includes(node.moduleSpecifier.text),
    );
    if (!runsProcesses) continue;
    const literals = stringLiterals(tree);
    const commits = literals.some(
      (text) => text === "commit" || /^git\b.*\scommit\b/.test(text.trim()),
    );
    if (!commits) continue;
    let signingOff = literals.some((text) => text.includes("commit.gpgsign=false"));
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "disableGitSigning"
      )
        signingOff = true;
      ts.forEachChild(node, visit);
    };
    visit(tree);
    if (!signingOff)
      errors.push(
        relative +
          ": runs git commit without turning signing off — call disableGitSigning() from shared/test/no-git-signing.mjs (or pass -c commit.gpgsign=false), or it fails on machines that sign commits",
      );
  }
  return errors;
}

/** Fixing beats suppressing: a rule exception in .oxlintrc.json says why it exists. */
export function oxlintReasonErrors(root) {
  const file = path.join(root, ".oxlintrc.json");
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const start = lines.findIndex((line) => /^\s*"rules"\s*:\s*\{/.test(line));
  if (start === -1) return [];
  const errors = [];
  let indent = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const key = /^(\s*)"([^"]+)"\s*:/.exec(lines[i]);
    if (!key) {
      if (/^\s*\}/.test(lines[i]) && (indent === null || lines[i].search(/\S/) < indent.length))
        break;
      continue;
    }
    indent ??= key[1];
    if (key[1] !== indent) continue; // a nested option, not a rule
    if (!/^\s*\/\//.test(lines[i - 1]))
      errors.push(
        '.oxlintrc.json: rule "' +
          key[2] +
          '" has no reason — add a // comment directly above it, or fix the code and drop the exception',
      );
  }
  return errors;
}

/** The README extension table indexes every package, so a new one needs a row. */
export function readmeIndexErrors(root) {
  const packages = path.join(root, "packages");
  if (!fs.existsSync(packages)) return [];
  const readme = path.join(root, "README.md");
  const rows = (fs.existsSync(readme) ? fs.readFileSync(readme, "utf8") : "")
    .split("\n")
    .filter((line) => line.startsWith("|"));
  return fs
    .readdirSync(packages, { withFileTypes: true })
    .filter((item) => item.isDirectory())
    .map((item) => item.name)
    .sort()
    .filter((name) => !rows.some((row) => row.includes("](./packages/" + name + "/README.md)")))
    .map(
      (name) =>
        "packages/" +
        name +
        ": no row in the README extension table — add | [`<name>`](./packages/" +
        name +
        "/README.md) | <what it is for> |",
    );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const root = path.resolve(import.meta.dirname, "..");
  const sizes = fileSizeReport(root);
  for (const { relative, lines } of sizes.watch)
    console.log(`watch: ${relative} is ${lines} lines`);
  const errors = [
    ...checkConventions(root),
    ...controlByteErrors(root),
    ...sharedHelperErrors(root),
    ...scriptEntryErrors(root),
    ...harnessIsolationErrors(root),
    ...checkSkillReferences(root),
    ...docReferenceErrors(root),
    ...hostApiErrors(root),
    ...gitSigningErrors(root),
    ...oxlintReasonErrors(root),
    ...readmeIndexErrors(root),
    ...sizes.errors,
  ];
  for (const error of errors) console.error(error);
  if (!errors.length) console.log("Repository conventions pass");
  process.exitCode = errors.length ? 1 : 0;
}
