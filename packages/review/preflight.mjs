// preflight.mjs — unified read-only pre-flight check for a diff.
//
// Composes in one pass (zero edits, zero LLM calls):
//   1. Changed files summary + blast_radius callers/importers
//   2. Affected test files (changed directly or importing changed files)
//   3. Leftover `[DEBUG-` markers in added diff lines
//   4. Lowered-bar / test-shortcut scan in added diff lines
//      (`.skip(`, `.only(`, `@ts-ignore`, `@ts-expect-error`,
//       bare `eslint-disable` / `oxlint-disable` without reason)

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { workingTree } from "../../shared/revision.mjs";
import { analyzeBlast } from "./blast.mjs";
import { isTestFile } from "./imports.mjs";

const LIST_LIMIT = 10;
const SNIPPET_LIMIT = 80;
const DEBUG_MARKER_RE = /\[DEBUG-[^\s\]]*\]?/;
const SKIP_RE = /\.skip\s*\(/;
const ONLY_RE = /\.only\s*\(/;
const TS_IGNORE_RE = /@ts-ignore\b/;
const TS_EXPECT_ERROR_RE = /@ts-expect-error\b/;
const LINT_DISABLE_RE = /\b(eslint|oxlint)-disable(?:-next-line|-line)?\b(.*)/;
const REASON_RE = /(?:^|\s)--\s*\S/;
const DOC_FILE_RE = /\.md$/i;

/**
 * Parse `/preflight [worktree|staged|<ref>]` arguments.
 * Defaults to `{ scope: "worktree" }`.
 */
export function parsePreflightArgs(args) {
  const tokens = String(args ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return { scope: "worktree", ref: undefined };
  if (tokens.length === 1) {
    const [first] = tokens;
    if (first === "worktree" || first === "staged") return { scope: first, ref: undefined };
    if (first === "range") {
      return { error: "Usage: /preflight [worktree|staged|<ref>]" };
    }
    return { scope: "range", ref: first };
  }
  if (tokens.length === 2 && tokens[0] === "range") {
    return { scope: "range", ref: tokens[1] };
  }
  return { error: "Usage: /preflight [worktree|staged|<ref>]" };
}

const exec = promisify(execFile);

/** Keep snapshot objects private to this check, including blobs of untracked files. */
export async function readWorktreeDiff(cwd, ref, diffArgs) {
  const opts = { cwd, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 };
  let objects;
  try {
    objects = await mkdtemp(path.join(tmpdir(), "pi-preflight-"));
    const { stdout } = await exec(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
      opts,
    );
    const env = {
      ...process.env,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [
        JSON.stringify(stdout.replace(/\n$/, "")),
        process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
      ]
        .filter(Boolean)
        .join(path.delimiter),
    };
    const tree = await workingTree(cwd, env);
    if (!tree) return [null, null];
    const diff = async (flags) =>
      (await exec("git", ["diff", ...flags, ref, tree, "--"], { ...opts, env })).stdout;
    return await Promise.all([diff(diffArgs), diff(["--name-only"])]);
  } catch {
    return [null, null];
  } finally {
    if (objects) await rm(objects, { recursive: true, force: true });
  }
}

/** A non-empty ref that git cannot mistake for an option. */
export function usableRef(ref) {
  return typeof ref === "string" && ref !== "" && !ref.startsWith("-");
}

/**
 * Parse unified diff (`--src-prefix=a/ --dst-prefix=b/`) into changed file
 * paths and added lines with 1-based new-file line numbers.
 */
export function extractAddedLines(diff) {
  const changed = new Set();
  const addedLines = [];
  let currentFile = null;
  let pendingOldFile = null;
  let newLine = 0;

  for (const raw of String(diff ?? "").split("\n")) {
    const oldHeader = /^--- a\/(.+)$/.exec(raw);
    if (oldHeader) {
      pendingOldFile = oldHeader[1];
      continue;
    }
    if (raw === "+++ /dev/null") {
      if (pendingOldFile) changed.add(pendingOldFile);
      currentFile = null;
      pendingOldFile = null;
      continue;
    }
    const newHeader = /^\+\+\+ b\/(.+)$/.exec(raw);
    if (newHeader) {
      currentFile = newHeader[1];
      changed.add(currentFile);
      pendingOldFile = null;
      newLine = 0;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!currentFile) continue;
    if (raw.startsWith("+")) {
      addedLines.push({ file: currentFile, line: newLine, text: raw.slice(1) });
      newLine += 1;
    } else if (raw.startsWith(" ")) {
      newLine += 1;
    }
  }

  return {
    changedFiles: [...changed].sort(),
    addedLines,
  };
}

function trimSnippet(text) {
  const compact = text.trim();
  return compact.length > SNIPPET_LIMIT ? `${compact.slice(0, SNIPPET_LIMIT - 1)}…` : compact;
}

/** Extract comment text from a single code line, ignoring `//` and `/*` inside strings. */
function extractLineComment(line) {
  if (/^\s*\*/.test(line)) return line.replace(/^\s*\*\s?/, "");
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") {
      return line.slice(i + 2);
    }
    if (ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      return end === -1 ? line.slice(i + 2) : line.slice(i + 2, end);
    }
  }
  return null;
}

/** Scan added diff lines for leftover `[DEBUG-` markers. */
export function scanDebugMarkers(addedLines) {
  const findings = [];
  for (const { file, line, text } of addedLines) {
    const match = DEBUG_MARKER_RE.exec(text);
    if (!match) continue;
    findings.push({
      file,
      line,
      marker: match[0],
      snippet: trimSnippet(text),
    });
  }
  return findings;
}

/**
 * Scan added diff lines for lowered-bar shortcuts:
 * `.skip(`, `.only(`, `@ts-ignore`, `@ts-expect-error`, and bare
 * `eslint-disable` / `oxlint-disable` without a `-- <reason>` explanation.
 */
export function scanLoweredBar(addedLines) {
  const findings = [];
  for (const { file, line, text } of addedLines) {
    if (DOC_FILE_RE.test(file)) continue;
    const snippet = trimSnippet(text);

    if (SKIP_RE.test(text)) {
      findings.push({ file, line, kind: ".skip(", snippet });
    }
    if (ONLY_RE.test(text)) {
      findings.push({ file, line, kind: ".only(", snippet });
    }

    const comment = extractLineComment(text);
    if (!comment) continue;

    if (TS_IGNORE_RE.test(comment)) {
      findings.push({ file, line, kind: "@ts-ignore", snippet });
    }
    if (TS_EXPECT_ERROR_RE.test(comment)) {
      findings.push({ file, line, kind: "@ts-expect-error", snippet });
    }
    const lintMatch = LINT_DISABLE_RE.exec(comment);
    if (lintMatch && !REASON_RE.test(lintMatch[2])) {
      findings.push({ file, line, kind: `bare ${lintMatch[1]}-disable`, snippet });
    }
  }
  return findings;
}

/**
 * Test files affected by `changedFiles`: changed directly or importing a
 * changed file (directly or transitively) via the import graph.
 */
export function findAffectedTests(changedFiles, importGraph = null) {
  const direct = changedFiles.filter((f) => isTestFile(f)).sort();
  const directSet = new Set(direct);
  const imported = [];
  if (importGraph && changedFiles.length > 0) {
    for (const file of importGraph.transitiveImportersOf(changedFiles)) {
      if (isTestFile(file) && !directSet.has(file)) imported.push(file);
    }
  }
  imported.sort();
  return {
    direct,
    imported,
    all: [...direct, ...imported].sort(),
  };
}

/**
 * Run all read-only pre-flight checks in a single pass.
 *
 * @param {{
 *   diff: string,
 *   changedFiles?: string[],
 *   grep?: (name: string) => Promise<string[]> | string[],
 *   importGraph?: Awaited<ReturnType<import("./imports.mjs").buildImportGraph>> | null,
 *   scope?: "worktree" | "staged" | "range",
 *   ref?: string | null,
 * }} opts
 */
export async function runPreflight({
  diff,
  changedFiles = [],
  grep,
  importGraph = null,
  scope = "worktree",
  ref = null,
}) {
  const { changedFiles: diffFiles, addedLines } = extractAddedLines(diff);
  const files = [...new Set([...changedFiles, ...diffFiles])].sort();

  if (files.length === 0) {
    return {
      scope,
      ref: ref ?? null,
      status: "clean",
      empty: true,
      changedFiles: [],
      blast: {
        changed: [],
        symbols: [],
        totalSymbols: 0,
        truncated: false,
        fileImporters: {},
      },
      affectedTests: { direct: [], imported: [], all: [] },
      debugMarkers: [],
      loweredBar: [],
    };
  }

  const blast = await analyzeBlast(diff, grep, { importGraph });
  const affectedTests = findAffectedTests(files, importGraph);
  const debugMarkers = scanDebugMarkers(addedLines);
  const loweredBar = scanLoweredBar(addedLines);

  const hasUntested = blast.symbols.some((s) => s.untested);
  const status =
    debugMarkers.length > 0 || loweredBar.length > 0 || hasUntested ? "attention" : "clean";

  return {
    scope,
    ref: ref ?? null,
    status,
    empty: false,
    changedFiles: files,
    blast,
    affectedTests,
    debugMarkers,
    loweredBar,
  };
}

function summarizeList(items, limit = 5) {
  if (items.length === 0) return "";
  const shown = items.slice(0, limit).join(", ");
  return items.length > limit ? `${shown}, … +${items.length - limit}` : shown;
}

/** Format a pre-flight result into a crisp, scannable checklist. */
export function formatPreflight(result) {
  const scopeLabel = result.scope === "range" && result.ref ? `range ${result.ref}` : result.scope;
  const header = `Preflight (${scopeLabel}): ${result.status.toUpperCase()}`;
  if (result.empty) {
    return `${header}\n- [ok] No changes to inspect.`;
  }

  const lines = [header];

  // 1. Changed files
  lines.push(
    `- [ok] Changed files: ${result.changedFiles.length} (${summarizeList(result.changedFiles)})`,
  );

  // 2. Blast radius callers/importers
  const outsideCallers = new Set();
  for (const sym of result.blast.symbols) {
    for (const f of sym.outside) outsideCallers.add(f);
  }
  for (const callers of Object.values(result.blast.fileImporters)) {
    for (const f of callers) outsideCallers.add(f);
  }
  const untestedSymbols = result.blast.symbols.filter((s) => s.untested);
  const blastMark = untestedSymbols.length > 0 ? "warn" : "ok";
  const blastParts = [];
  if (result.blast.totalSymbols > 0) {
    blastParts.push(`${result.blast.totalSymbols} symbol(s) touched`);
  }
  blastParts.push(
    outsideCallers.size > 0
      ? `${outsideCallers.size} outside caller/importer file(s)`
      : "no outside callers",
  );
  if (untestedSymbols.length > 0) {
    blastParts.push(`${untestedSymbols.length} untested symbol(s)`);
  }
  lines.push(`- [${blastMark}] Blast radius: ${blastParts.join("; ")}`);

  const symbolDetails = result.blast.symbols.filter((s) => s.outside.length > 0 || s.untested);
  for (const sym of symbolDetails.slice(0, LIST_LIMIT)) {
    const untestedNote = sym.untested ? " — no test mentions it" : "";
    lines.push(
      `  ${sym.name} (${sym.file}): ${sym.outside.length} caller file(s) outside the diff${untestedNote}`,
    );
    for (const caller of sym.outside.slice(0, 5)) lines.push(`    ${caller}`);
    if (sym.outside.length > 5) lines.push(`    … ${sym.outside.length - 5} more`);
  }
  if (symbolDetails.length > LIST_LIMIT) {
    lines.push(`  … ${symbolDetails.length - LIST_LIMIT} more symbol(s)`);
  }
  if (symbolDetails.length === 0 && outsideCallers.size > 0) {
    const importerEntries = Object.entries(result.blast.fileImporters);
    for (const [file, callers] of importerEntries.slice(0, LIST_LIMIT)) {
      lines.push(`  ${file} imported by: ${summarizeList(callers)}`);
    }
    if (importerEntries.length > LIST_LIMIT) {
      lines.push(`  … ${importerEntries.length - LIST_LIMIT} more file(s)`);
    }
  }

  // 3. Affected test files
  const tests = result.affectedTests.all;
  lines.push(
    tests.length > 0
      ? `- [ok] Affected tests: ${tests.length} (${summarizeList(tests)})`
      : "- [ok] Affected tests: none",
  );

  // 4. Debug markers
  if (result.debugMarkers.length === 0) {
    lines.push("- [ok] Debug markers: none");
  } else {
    lines.push(`- [warn] Debug markers: ${result.debugMarkers.length}`);
    for (const item of result.debugMarkers.slice(0, LIST_LIMIT)) {
      lines.push(`  ${item.file}:${item.line}: ${item.snippet}`);
    }
    if (result.debugMarkers.length > LIST_LIMIT) {
      lines.push(`  … ${result.debugMarkers.length - LIST_LIMIT} more`);
    }
  }

  // 5. Lowered-bar / test shortcuts
  if (result.loweredBar.length === 0) {
    lines.push("- [ok] Lowered-bar / shortcuts: none");
  } else {
    lines.push(`- [warn] Lowered-bar / shortcuts: ${result.loweredBar.length}`);
    for (const item of result.loweredBar.slice(0, LIST_LIMIT)) {
      lines.push(`  ${item.file}:${item.line}: ${item.kind} — ${item.snippet}`);
    }
    if (result.loweredBar.length > LIST_LIMIT) {
      lines.push(`  … ${result.loweredBar.length - LIST_LIMIT} more`);
    }
  }

  return lines.join("\n");
}
