// blast.mjs — who else calls what a diff touches.
//
// A small-looking change to a shared helper breaks callers the diff never
// shows. This lists every definition the diff adds, removes or edits, resolves
// TS/JS callers through the repository's import graph (falling back to
// `git grep -w` for non-JS files or unresolved edges), and splits the hits into
// files the diff already changes and callers outside it. A symbol no test file
// mentions is called out: nothing would notice if it broke. It finds callers;
// proving the change is safe for them is a run, not a grep.

import { isJsTsFile, isTestFile } from "./imports.mjs";

// Exported only, at column 0: another file can call nothing else, and grepping the
// name of a local drowns the report in words like "head" and "failed".
const DEFINITION =
  /^export\s+(?:default\s+)?(?:async\s+)?(?:function\s*\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/;
const MIN_NAME = 4;

/** The exported definition a line starts, if any: `function f`, `const f =`, `class F`. */
export function definitionNames(line) {
  const name = DEFINITION.exec(line)?.[1];
  return name && name.length >= MIN_NAME ? [name] : [];
}

/**
 * Per changed file, the definitions the diff touches. Needs
 * `--src-prefix=a/ --dst-prefix=b/`: a user's diff.mnemonicPrefix or
 * diff.noprefix changes the header this reads. Added and removed lines
 * count, and so does the hunk header's enclosing definition: editing a body
 * changes the function without ever showing its name.
 */
export function touchedSymbols(diff) {
  const files = new Map();
  let file = null;
  for (const line of diff.split("\n")) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header) {
      file = header[1];
      files.set(file, new Set());
      if (!isJsTsFile(file)) file = null;
      continue;
    }
    if (!file || line.startsWith("---")) continue;
    let text = null;
    if (line.startsWith("@@")) text = line.replace(/^@@[^@]*@@\s?/, "");
    else if (line.startsWith("+") || line.startsWith("-")) text = line.slice(1);
    if (text) for (const name of definitionNames(text)) files.get(file).add(name);
  }
  return files;
}

/** Split hits for one symbol into the diff's own files, outside callers and tests. */
export function classifyHits(allHits, changedFiles) {
  const hitFiles = allHits.filter((f) => isJsTsFile(f));
  const outside = hitFiles.filter((f) => !changedFiles.has(f));
  return {
    outside: outside.filter((f) => !isTestFile(f)),
    tests: hitFiles.filter((f) => isTestFile(f)),
  };
}

const MAX_SYMBOLS = 25;

/**
 * Filter grep hits for `file` using the import graph when available, keeping
 * resolved importers and falling back to grep hits for unresolved or unscanned
 * files.
 */
function resolveSymbolHits(rawHits, file, changed, importGraph) {
  if (!importGraph || !isJsTsFile(file) || !importGraph.files.has(file)) {
    return rawHits;
  }
  const importers = importGraph.importersOf(file);
  return rawHits.filter(
    (hit) =>
      changed.has(hit) ||
      importers.has(hit) ||
      importGraph.unresolvedFiles.has(hit) ||
      importGraph.fileCapped ||
      !importGraph.scannedFiles.has(hit),
  );
}

/**
 * Structured blast-radius analysis.
 *
 * @param {string} diff
 * @param {(name: string) => Promise<string[]> | string[]} grep
 * @param {{ importGraph?: Awaited<ReturnType<import("./imports.mjs").buildImportGraph>> }} [options]
 */
export async function analyzeBlast(diff, grep, options = {}) {
  const { importGraph = null } = options;
  const touched = touchedSymbols(diff);
  const changed = new Set(touched.keys());
  const symbols = [];
  const fileImporters = {};
  const seen = new Set();

  for (const [file, names] of touched) {
    if (importGraph && isJsTsFile(file) && importGraph.files.has(file)) {
      const outsideImporters = [...importGraph.importersOf(file)]
        .filter((f) => !changed.has(f) && !isTestFile(f))
        .sort();
      if (outsideImporters.length > 0) fileImporters[file] = outsideImporters;
    }

    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (seen.size > MAX_SYMBOLS) continue;
      let rawHits = [];
      if (grep) {
        rawHits = await grep(name);
      } else if (importGraph && isJsTsFile(file) && importGraph.files.has(file)) {
        rawHits = [...importGraph.importersOf(file)];
      }
      const hits = resolveSymbolHits(rawHits, file, changed, importGraph);
      const { outside, tests } = classifyHits(hits, changed);
      symbols.push({
        name,
        file,
        outside,
        tests,
        untested: tests.length === 0,
      });
    }
  }

  return {
    changed: [...changed].sort(),
    symbols,
    totalSymbols: seen.size,
    truncated: seen.size > MAX_SYMBOLS,
    fileImporters,
  };
}

/** `grep(name)` resolves to the tracked files that mention the name. */
export async function report(diff, grep, options = {}) {
  const analysis = await analyzeBlast(diff, grep, options);
  if (analysis.totalSymbols === 0) return "No definitions touched.";
  const lines = [];
  for (const { name, file, outside, untested } of analysis.symbols) {
    const untestedNote = untested ? " — no test mentions it" : "";
    if (outside.length === 0 && !untestedNote) continue;
    lines.push(
      `${name} (${file}): ${outside.length} caller file(s) outside the diff${untestedNote}`,
    );
    for (const f of outside.slice(0, 8)) lines.push(`  ${f}`);
    if (outside.length > 8) lines.push(`  … ${outside.length - 8} more`);
  }
  if (analysis.truncated) {
    lines.push(`Checked the first ${MAX_SYMBOLS} of ${analysis.totalSymbols} definitions.`);
  }
  return lines.length
    ? lines.join("\n")
    : `${analysis.totalSymbols} definition(s) touched; no outside callers.`;
}
