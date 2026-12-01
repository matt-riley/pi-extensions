// imports.mjs — lightweight JS/TS import graph builder for review checks.
//
// Uses shared/import-graph.mjs and shared/inventory.mjs without cross-package
// imports. Parses static imports, re-exports, dynamic imports, and CommonJS
// require() calls while ignoring comments.

import { readFile as fsReadFile } from "node:fs/promises";
import path from "node:path";

import { collectEdges, loadImportGraph } from "../../shared/import-graph.mjs";
import { findRepoRoot, listRepoFiles } from "../../shared/inventory.mjs";

const JS_TS_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export function isJsTsFile(rel) {
  return JS_TS_FILE.test(rel);
}

export function isTestFile(rel) {
  return TEST_FILE.test(rel);
}

/**
 * Strip JS/TS comments while preserving newlines and string literals.
 * Single/double-quoted strings reset on unescaped newlines so a quote inside a
 * regex literal on one line cannot swallow the rest of the file.
 */
function stripComments(source) {
  const out = [];
  const len = source.length;
  let i = 0;
  let state = "code"; // "code" | "single" | "double" | "template" | "line" | "block"
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        out.push("  ");
        i += 2;
        state = "line";
        continue;
      }
      if (ch === "/" && next === "*") {
        out.push("  ");
        i += 2;
        state = "block";
        continue;
      }
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === "`") state = "template";
      out.push(ch);
      i += 1;
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        out.push("\n");
        state = "code";
      } else {
        out.push(" ");
      }
      i += 1;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        out.push("  ");
        i += 2;
        state = "code";
      } else {
        out.push(ch === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }
    // String or template literal
    if (ch === "\\") {
      out.push(ch);
      if (i + 1 < len) {
        out.push(source[i + 1]);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (state === "single" && (ch === "'" || ch === "\n")) state = "code";
    else if (state === "double" && (ch === '"' || ch === "\n")) state = "code";
    else if (state === "template" && ch === "`") state = "code";
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function lineIndex(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "\n") starts.push(i + 1);
  }
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

const IMPORT_RE =
  /(?:^|[;\n])\s*import\s+(type\s+)?(?:(?:\*\s+as\s+[\w$]+|[\w$]+(?:\s*,\s*(?:\{[^;{}]*\}|\*\s+as\s+[\w$]+))?|\{[^;{}]*\})\s+from\s+)?(['"])([^'"\n]+)\2/g;
const REEXPORT_RE =
  /(?:^|[;\n])\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^;{}]*\})\s+from\s+(['"])([^'"\n]+)\1/g;
const DYNAMIC_IMPORT_RE = /(?<![.\w$])import\s*\(\s*([^)]*)\)/g;
const REQUIRE_RE = /(?<![.\w$])require\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;
const STATIC_LITERAL_RE = /^(?:(['"])([^'"\n]+)\1|`([^`${}\n]+)`)(?:\s*,[\s\S]*)?$/;

/**
 * Parse JS/TS module specifiers into the shape `shared/import-graph.mjs`
 * `collectEdges` expects: `{ imports, reexports, dynamicImports }`.
 */
export function parseImports(source) {
  const text = stripComments(String(source ?? ""));
  const lineOf = lineIndex(text);
  const imports = [];
  const reexports = [];
  const dynamicImports = [];

  for (const match of text.matchAll(IMPORT_RE)) {
    const typeOnly = Boolean(match[1]);
    const spec = match[3];
    const line = lineOf(match.index + match[0].indexOf("import"));
    imports.push({ source: spec, typeOnly, line });
  }

  for (const match of text.matchAll(REEXPORT_RE)) {
    const spec = match[2];
    const line = lineOf(match.index + match[0].indexOf("export"));
    reexports.push({ source: spec, line });
  }

  for (const match of text.matchAll(DYNAMIC_IMPORT_RE)) {
    const arg = match[1].trim();
    const lit = STATIC_LITERAL_RE.exec(arg);
    const specifier = lit ? (lit[2] ?? lit[3] ?? null) : null;
    const line = lineOf(match.index);
    dynamicImports.push({ specifier, line });
  }

  for (const match of text.matchAll(REQUIRE_RE)) {
    const spec = match[2];
    const line = lineOf(match.index);
    imports.push({ source: spec, typeOnly: false, line });
  }

  return { imports, reexports, dynamicImports };
}

function addEdge(map, key, value) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function walkGraph(start, adjacency) {
  const seen = new Set(start);
  const queue = [...start];
  for (let i = 0; i < queue.length; i += 1) {
    for (const next of adjacency.get(queue[i]) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/**
 * Build a reverse-navigable import graph for TS/JS files in `files`.
 *
 * @param {{
 *   files: string[],
 *   readFile: (rel: string) => Promise<string | null>,
 *   maxFiles?: number,
 *   maxBytes?: number,
 *   inventoryCapped?: boolean,
 * }} opts
 */
export async function buildImportGraph({
  files,
  readFile,
  maxFiles,
  maxBytes,
  inventoryCapped = false,
}) {
  const all = [...new Set(files)].sort();
  const sourceFiles = all.filter((f) => isJsTsFile(f));
  const graph = await loadImportGraph({ files: all, readFile });
  const { edges, incomplete, scanned } = await collectEdges({
    graph,
    files: sourceFiles,
    readFile,
    parse: parseImports,
    ...(maxFiles !== undefined ? { maxFiles } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  });

  const reverseAll = new Map();
  const reverseReexports = new Map();
  for (const { from, to, kind } of edges) {
    addEdge(reverseAll, to, from);
    if (kind === "reexport") addEdge(reverseReexports, to, from);
  }

  const unresolvedFiles = new Set();
  let fileCapped = inventoryCapped;
  for (const gap of incomplete) {
    if (gap.kind === "file-cap") {
      fileCapped = true;
      continue;
    }
    if (gap.kind === "dynamic-import" && gap.literal && gap.resolved) continue;
    if (gap.file) unresolvedFiles.add(gap.file);
  }

  const scannedFiles = new Set(sourceFiles.slice(0, scanned));

  /** Direct importers of `targetFile` plus importers of any module re-exporting it. */
  const importersOf = (targetFile) => {
    const exporting = walkGraph([targetFile], reverseReexports);
    const result = new Set();
    for (const mod of exporting) {
      for (const caller of reverseAll.get(mod) ?? []) {
        if (caller !== targetFile) result.add(caller);
      }
    }
    return result;
  };

  /** All files that directly or transitively import any file in `targetFiles`. */
  const transitiveImportersOf = (targetFiles) => {
    const starts = [...targetFiles];
    const reached = walkGraph(starts, reverseAll);
    for (const f of starts) reached.delete(f);
    return reached;
  };

  return {
    files: graph.files,
    scannedFiles,
    edges,
    incomplete,
    unresolvedFiles,
    fileCapped,
    reverseAll,
    reverseReexports,
    importersOf,
    transitiveImportersOf,
  };
}

/**
 * Load the repository file inventory and build its TS/JS import graph.
 */
export async function loadRepoImportGraph({ cwd, exec, maxFiles, maxBytes }) {
  const { root } = await findRepoRoot(cwd, exec);
  const { files, truncated } = await listRepoFiles({ root, exec });
  const readFile = async (rel) => {
    try {
      return await fsReadFile(path.join(root, rel), "utf8");
    } catch {
      return null;
    }
  };
  return buildImportGraph({
    files,
    readFile,
    maxFiles,
    maxBytes,
    inventoryCapped: truncated,
  });
}
