// prose-audit.mjs — `/prose-audit`: sort the instructions pi loaded into the
// prompt into dead, enforceable or keep-as-prose.
//
// The file list comes from pi's own ctx.getSystemPromptOptions() (contextFiles
// and skills), never from guessed paths. Classification is static and
// deterministic: no model, no network. Read-only by construction: this module
// only ever reads, and a lookup it cannot trust scans nothing.

import { readFile as fsReadFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { isProjectTrusted } from "../../shared/package-settings.mjs";

const MIN_WORDS = 3;
const DUPLICATE_MIN_WORDS = 4;
const OUTPUT_DIRS = new Set(["coverage", "dist", "build", "out", "target", "node_modules", "tmp"]);
const PATH_EXTENSION = /\.(md|mjs|cjs|js|ts|tsx|json|toml|ya?ml|sh)$/i;
const CREDENTIAL_NAME = /auth|credential|secret|token|password|\.env|\.pem|\.key/i;
const KEEP_REASON = "judgement guidance; no stale reference or mechanical rule applies";
const REPORT_GROUPS = [
  ["dead", "Dead"],
  ["enforceable", "Enforceable"],
  ["keep", "Keep as prose"],
];

const ENFORCEABLE_RULES = [
  [
    /\b(never|do not|don't|must not|avoid)\s+(use|using|call|import|write|add|commit)\b[^.]*`[^`]+`/i,
    "a banned construct; a lint rule (no-restricted-syntax or imports) can fail the build instead",
  ],
  [
    /\b(line length|\d+\s*(columns|cols|characters|chars)\b|indent(ation|ing)?|indent with|tabs? (or|vs|over) spaces|use (tabs|spaces)|semicolons?|trailing (comma|newline|whitespace)|single quotes|double quotes|import order|sort(ed)? imports|camelCase|snake_case|kebab-case|PascalCase)\b/i,
    "a style rule; the formatter or linter can enforce it",
  ],
  [
    /\b(under|below|no more than|at most|max(imum)?|limit(ed)? to)\s+\d[\d,]*\s*(lines|files|kb|bytes|words)\b/i,
    "a numeric limit; a check script or test can enforce it",
  ],
  [
    /\b(conventional commits?|commit messages? (must|should|format)|commitlint)\b/i,
    "a commit format; a commit-msg hook or commitlint can enforce it",
  ],
  [
    /\b(run|runs|must pass|should pass|passes|pass)\b[^.]*\b(tests?|lint(ing)?|type-?check|formatter|format check|build)\b[^.]*\b(before|prior to)\b[^.]*\b(commit(ting)?|push(ing)?|merg(e|ing)|opening)\b/i,
    "a gate before commit or merge; a pre-commit hook or CI can enforce it",
  ],
  [
    /\bbefore (you )?(commit(ting)?|push(ing)?|merg(e|ing)|opening)\b[^.]*\b(run|tests?|lint(ing)?|type-?check|build)\b/i,
    "a gate before commit or merge; a pre-commit hook or CI can enforce it",
  ],
  [
    /\b(always|must)\b[^.]*\b(type annotations?|explicit types?|strict mode)\b|\bnever use `?any`?\b/i,
    "a typing rule; tsconfig strictness or a lint rule can enforce it",
  ],
  [
    /\b(every|each|all)\b[^.]*\b(must|needs? to|has to|should)\b[^.]*\b(declare|have|be listed|include|export|register|contain)\b/i,
    "a structural invariant; a test over the repository can enforce it",
  ],
];

function normalizeText(text) {
  return text
    .toLowerCase()
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wordCount(text) {
  return text.split(/\s+/).filter(Boolean).length;
}

function stripFrontmatter(lines) {
  if (lines[0]?.trim() !== "---") return 0;
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  return close === -1 ? 0 : close + 1;
}

const ABBREVIATION_END = /\b(e\.g|i\.e|vs|etc)\.$/i;

function sentencesOf(block) {
  const text = block.lines.join(" ");
  const starts = [];
  let offset = 0;
  for (const [i, line] of block.lines.entries()) {
    starts.push({ offset, line: block.start + i });
    offset += line.length + 1;
  }
  const lineAt = (at) => starts.findLast((s) => s.offset <= at).line;
  const parts = [];
  const boundary = /(?<=[.!?])\s+(?=[A-Z`"'([])/g;
  let from = 0;
  for (const match of text.matchAll(boundary)) {
    const piece = text.slice(from, match.index);
    if (ABBREVIATION_END.test(piece)) continue;
    parts.push({ at: from, text: piece });
    from = match.index + match[0].length;
  }
  parts.push({ at: from, text: text.slice(from) });
  return parts.map((p) => ({ line: lineAt(p.at), text: p.text.trim() }));
}

/** Instruction units in markdown: one per list item, one per sentence elsewhere. */
export function splitInstructions(markdown) {
  const lines = String(markdown).split(/\r?\n/);
  const units = [];
  let block = null;
  let fence = null;
  const flush = () => {
    if (!block) return;
    const found = block.item
      ? [{ line: block.start, text: block.lines.join(" ").trim() }]
      : sentencesOf(block);
    for (const unit of found) if (wordCount(unit.text) >= MIN_WORDS) units.push(unit);
    block = null;
  };
  for (let i = stripFrontmatter(lines); i < lines.length; i++) {
    const raw = lines[i];
    const lineNo = i + 1;
    const fenceMark = raw.match(/^\s*(```+|~~~+)/)?.[1];
    if (fence) {
      if (fenceMark && fenceMark[0] === fence) fence = null;
      continue;
    }
    if (fenceMark) {
      flush();
      fence = fenceMark[0];
      continue;
    }
    const line = raw.replace(/^\s*>\s?/, "");
    const item = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/);
    if (!line.trim() || /^\s*#{1,6}\s/.test(line) || /^\s*\|/.test(line) || /^\s*<!--/.test(line)) {
      flush();
    } else if (item) {
      flush();
      block = { item: true, start: lineNo, lines: [item[1].trim()] };
    } else if (block) {
      block.lines.push(line.trim());
    } else {
      block = { item: false, start: lineNo, lines: [line.trim()] };
    }
  }
  flush();
  return units;
}

function pathCandidate(token) {
  const bare = token.replace(/[:#]\d.*$/, "");
  if (bare.length < 2 || /\s/.test(bare) || /[*?[\]{}<>$|;&=,]/.test(bare)) return null;
  if (bare.includes("://") || /^[~@/#-]/.test(bare)) return null;
  const concrete = PATH_EXTENSION.test(bare) || bare.endsWith("/") || /^\.{1,2}\//.test(bare);
  if (!concrete || !bare.includes("/")) return null;
  const first = bare.replace(/^\.\//, "").split("/")[0];
  return OUTPUT_DIRS.has(first) ? null : bare;
}

async function anyExists(exists, candidates) {
  for (const candidate of candidates) if (await exists(candidate)) return true;
  return false;
}

async function staleReason(text, ctx) {
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const rel = pathCandidate(match[1]);
    if (!rel) continue;
    const bases = ctx.scope === "project" ? [ctx.dir, ctx.cwd] : [ctx.dir];
    const found = await anyExists(
      ctx.exists,
      bases.map((base) => path.resolve(base, rel)),
    );
    if (!found) return `\`${rel}\` does not exist`;
  }
  if (ctx.scope === "project" && ctx.scripts) {
    for (const match of text.matchAll(/\bnpm run ([A-Za-z0-9:_.-]+)/g)) {
      if (!ctx.scripts.has(match[1])) {
        return `\`npm run ${match[1]}\` is not a script in package.json`;
      }
    }
  }
  return null;
}

/**
 * Group each unit: dead (a repeat, or it names a missing path or script),
 * enforceable (matches a mechanical rule) or keep. Dead wins over enforceable.
 * `seen` carries first occurrences across files so repeats are found anywhere.
 */
export async function classifyInstructions(units, ctx, seen) {
  const out = [];
  for (const unit of units) {
    const base = { file: ctx.file, line: unit.line, text: unit.text };
    const key = normalizeText(unit.text);
    const first = seen.get(key);
    const stale = first ? null : await staleReason(unit.text, ctx);
    const rule = ENFORCEABLE_RULES.find(([pattern]) => pattern.test(unit.text));
    if (first) {
      out.push({ ...base, group: "dead", reason: `duplicates ${first}` });
    } else if (stale) {
      out.push({ ...base, group: "dead", reason: stale });
    } else if (rule) {
      out.push({ ...base, group: "enforceable", reason: rule[1] });
    } else {
      out.push({
        ...base,
        group: "keep",
        reason: KEEP_REASON,
      });
    }
    if (!first && wordCount(key) >= DUPLICATE_MIN_WORDS) {
      seen.set(key, `${ctx.file}:${unit.line}`);
    }
  }
  return out;
}

function expandTilde(value) {
  if (value === "~") return homedir();
  return /^~[\\/]/.test(value) ? path.join(homedir(), value.slice(2)) : value;
}

/** Pi's agent dir: PI_CODING_AGENT_DIR when set, else ~/.pi/agent. Used only to label scope. */
export function agentDirFor(env = process.env) {
  const fromEnv = env.PI_CODING_AGENT_DIR;
  return fromEnv ? expandTilde(fromEnv) : path.join(homedir(), ".pi", "agent");
}

function failure(error) {
  return { error, files: [], findings: [], unreadable: [], refused: [] };
}

function listFromOptions(options) {
  if (!options || typeof options !== "object") {
    return "getSystemPromptOptions() returned nothing usable";
  }
  if (!Array.isArray(options.contextFiles)) return "pi did not report contextFiles";
  if (!Array.isArray(options.skills)) return "pi did not report skills";
  return [
    ...options.contextFiles.map((f) => ({ kind: "context", path: f?.path })),
    ...options.skills.map((s) => ({ kind: "skill", path: s?.filePath })),
  ];
}

function refusal(entry) {
  const file = entry.path;
  if (typeof file !== "string" || !path.isAbsolute(file)) {
    return "not an absolute path, so it is not guessed";
  }
  if (!/\.md$/i.test(file)) return "not a markdown instruction file";
  if (CREDENTIAL_NAME.test(path.basename(file))) return "credential-like file name";
  return null;
}

async function pathExists(file) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    return !(error.code === "ENOENT" || error.code === "ENOTDIR");
  }
}

async function scriptsOf(cwd, readFile) {
  try {
    const parsed = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8"));
    return parsed?.scripts && typeof parsed.scripts === "object"
      ? new Set(Object.keys(parsed.scripts))
      : null;
  } catch {
    return null;
  }
}

function within(file, dir) {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Audit what `options` (from ctx.getSystemPromptOptions()) says pi loaded.
 * Fails closed: an unusable lookup scans nothing. Unreadable or refused files
 * are returned, never skipped silently.
 */
export async function auditPromptFiles(options, deps = {}) {
  const readFile = deps.readFile ?? fsReadFile;
  const agentDir = deps.agentDir ?? agentDirFor();
  const listed = listFromOptions(options);
  if (typeof listed === "string") return failure(listed);

  const cwd = typeof options.cwd === "string" ? options.cwd : (deps.cwd ?? process.cwd());
  const result = { files: [], findings: [], unreadable: [], refused: [] };
  const scripts = await scriptsOf(cwd, readFile);
  const seen = new Map();
  for (const entry of listed) {
    const reason = refusal(entry);
    if (reason) {
      result.refused.push({ file: String(entry.path), reason });
      continue;
    }
    let text;
    try {
      text = await readFile(entry.path, "utf8");
    } catch (error) {
      const code = error?.code ?? (error instanceof Error ? error.message : String(error));
      result.unreadable.push({ file: entry.path, reason: String(code) });
      continue;
    }
    const scope = within(entry.path, agentDir) ? "user" : "project";
    const units = splitInstructions(text);
    result.files.push({ path: entry.path, kind: entry.kind, scope, instructions: units.length });
    const ctx = {
      file: entry.path,
      scope,
      cwd,
      dir: path.dirname(entry.path),
      exists: pathExists,
      scripts,
    };
    result.findings.push(...(await classifyInstructions(units, ctx, seen)));
  }
  return result;
}

function shown(file, cwd) {
  const rel = cwd ? path.relative(cwd, file) : "";
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file;
}

function excerpt(text) {
  return text.length > 100 ? `${text.slice(0, 99)}…` : text;
}

/** Plain-text report: findings grouped, each with file:line, reason and an excerpt. */
export function formatReport(result, { cwd } = {}) {
  if (result.error) return `prose-audit: ${result.error}. Nothing was scanned.`;
  const count = (group) => result.findings.filter((f) => f.group === group).length;
  const user = result.files.filter((f) => f.scope === "user").length;
  const lines = [
    "prose-audit (report only, nothing was edited)",
    `Scanned ${result.files.length} files (${result.files.length - user} project, ${user} user-level), ` +
      `${result.findings.length} instructions: ${count("dead")} dead, ` +
      `${count("enforceable")} enforceable, ${count("keep")} keep as prose.`,
  ];
  for (const [title, items] of [
    ["Unreadable", result.unreadable],
    ["Not scanned", result.refused],
  ]) {
    if (!items.length) continue;
    lines.push("", `${title} (${items.length})`);
    for (const item of items) lines.push(`  ${shown(item.file, cwd)}: ${item.reason}`);
  }
  for (const [group, title] of REPORT_GROUPS) {
    const found = result.findings.filter((f) => f.group === group);
    const shared = group === "keep" ? ` ${KEEP_REASON}` : "";
    lines.push("", `${title} (${found.length})${shared}`);
    for (const f of found) {
      if (group === "keep") lines.push(`  ${shown(f.file, cwd)}:${f.line} "${excerpt(f.text)}"`);
      else lines.push(`  ${shown(f.file, cwd)}:${f.line} ${f.reason}`, `    "${excerpt(f.text)}"`);
    }
  }
  return lines.join("\n");
}

/**
 * Run the prose-audit classifier over .pi/principles.md to flag principles that
 * a lint, test, or CI check could enforce instead of prose. Fails closed when
 * the project is untrusted or the file is missing/unreadable.
 */
export async function auditPrinciplesFile(cwd, ctx, deps = {}) {
  if (!isProjectTrusted(ctx)) {
    return failure("project is not trusted; refusing to read .pi/principles.md");
  }
  const readFile = deps.readFile ?? fsReadFile;
  const file = path.join(cwd, ".pi", "principles.md");
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    const code = error?.code ?? (error instanceof Error ? error.message : String(error));
    return failure(`could not read .pi/principles.md (${code})`);
  }
  const scripts = await scriptsOf(cwd, readFile);
  const units = splitInstructions(text);
  const seen = new Map();
  const findings = await classifyInstructions(
    units,
    { file, scope: "project", cwd, dir: path.dirname(file), exists: pathExists, scripts },
    seen,
  );
  return {
    files: [{ path: file, kind: "principles", scope: "project", instructions: units.length }],
    findings,
    unreadable: [],
    refused: [],
  };
}
