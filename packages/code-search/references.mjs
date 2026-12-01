// references.mjs — find_references engine: trace importers of a file (direct
// and via re-export chains) and call-site lines for a symbol (handling aliased,
// default, and namespace imports, and skipping definition and import lines).
//
// Pure-ish: the cache, import graph (shared/import-graph.mjs), and file reader
// are passed in.

import { escapeRegExp } from "../../shared/gitignore.mjs";
import { isBinaryFile, suggestSymbols } from "./search.mjs";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_REEXPORT_DEPTH = 8;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SCAN_FILES = 20_000;
const LINE_TEXT_CAP = 160;
const MULTILINE_IMPORT_CAP = 40;

const DEF_KINDS = new Set([
  "function",
  "class",
  "interface",
  "type",
  "enum",
  "const",
  "variable",
  "field",
  "method",
  "namespace",
]);

function clampLimit(limit) {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, n);
}

/**
 * Build a map from target repo-relative path to every incoming import/re-export
 * edge across `files`.
 */
function buildReverseIndex(files, cache, graph) {
  const index = new Map();
  const push = (target, edge) => {
    let list = index.get(target);
    if (!list) {
      list = [];
      index.set(target, list);
    }
    list.push(edge);
  };

  for (const rel of files) {
    const entry = cache.files[rel];
    if (!entry || entry.symbolsDropped) continue;
    for (const rec of entry.imports ?? []) {
      if (!rec.source) continue;
      const resolved = graph.resolve(rec.source, rel);
      if (resolved.type !== "file") continue;
      push(resolved.rel, {
        from: rel,
        kind: rec.typeOnly ? "type" : "import",
        line: rec.line ?? null,
        names: rec.names ?? [],
        source: rec.source,
      });
    }
    for (const rec of entry.reexports ?? []) {
      if (!rec.source) continue;
      const resolved = graph.resolve(rec.source, rel);
      if (resolved.type !== "file") continue;
      push(resolved.rel, {
        from: rel,
        kind: "reexport",
        line: rec.line ?? null,
        names: rec.names ?? null,
        source: rec.source,
      });
    }
  }
  return index;
}

function getOrCreateMatcher(map, rel) {
  let m = map.get(rel);
  if (!m) {
    m = { directNames: new Set(), namespaceMembers: [], importLines: new Set() };
    map.set(rel, m);
  }
  return m;
}

/**
 * Match an import/re-export edge against `trackedName` (and optionally default
 * export). Returns whether the edge carries the symbol, local names bound,
 * namespace member usages, and any names that differ from the original `symbol`.
 */
function matchEdgeForSymbol(edge, trackedName, allowDefault, origSymbol) {
  if (edge.kind === "reexport" && edge.names === null) {
    // `export * from "..."` forwards every named export under its own name.
    return {
      matched: true,
      localNames: [trackedName],
      namespaceMembers: [],
      aliases: [],
      forwardNames: [trackedName],
    };
  }
  const localNames = [];
  const namespaceMembers = [];
  const aliases = [];
  const forwardNames = [];

  for (const nm of edge.names ?? []) {
    if (nm.imported === "*") {
      if (edge.kind === "reexport") {
        // `export * as ns from "..."` — the barrel re-exports the module under `ns`.
        aliases.push(nm.local);
        namespaceMembers.push({ ns: nm.local, member: trackedName });
      } else {
        namespaceMembers.push({ ns: nm.local, member: trackedName });
        aliases.push(`${nm.local}.${trackedName}`);
      }
      continue;
    }
    if (nm.imported === trackedName || (allowDefault && nm.imported === "default")) {
      localNames.push(nm.local);
      if (edge.kind === "reexport") forwardNames.push(nm.local);
      if (nm.local !== origSymbol) aliases.push(nm.local);
    }
  }

  const matched = localNames.length > 0 || namespaceMembers.length > 0;
  return { matched, localNames, namespaceMembers, aliases, forwardNames };
}

/**
 * Walk the reverse import graph starting at `file`, following re-export barrels
 * up to `MAX_REEXPORT_DEPTH` with cycle guards.
 */
function collectFileImporters({ file, symbol, cache, reverseIndex }) {
  const importers = [];
  const seenImporter = new Set();
  const fileMatchers = new Map();

  const recordImporter = (imp) => {
    const key = `${imp.rel}\0${imp.kind}\0${imp.line ?? ""}\0${imp.via ?? ""}`;
    if (seenImporter.has(key)) return;
    seenImporter.add(key);
    importers.push(imp);
  };

  if (!symbol) {
    const visitedBarrels = new Set([file]);
    const queue = [{ rel: file, via: null, depth: 0 }];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const edge of reverseIndex.get(cur.rel) ?? []) {
        if (edge.from === file) continue;
        recordImporter({
          rel: edge.from,
          kind: edge.kind,
          line: edge.line,
          via: cur.via,
          aliases: [],
        });
        if (
          edge.kind === "reexport" &&
          cur.depth < MAX_REEXPORT_DEPTH &&
          !visitedBarrels.has(edge.from)
        ) {
          visitedBarrels.add(edge.from);
          queue.push({ rel: edge.from, via: edge.from, depth: cur.depth + 1 });
        }
      }
    }
    importers.sort((a, b) => a.rel.localeCompare(b.rel) || (a.line ?? 0) - (b.line ?? 0));
    return { importers, fileMatchers };
  }

  const isDefaultInTarget =
    symbol === "default" ||
    Boolean(cache.files[file]?.symbols?.some((s) => s.name === symbol && s.defaultExport));

  const visited = new Set([`${file}\0${symbol}`]);
  const queue = [
    { rel: file, trackedName: symbol, allowDefault: isDefaultInTarget, via: null, depth: 0 },
  ];

  while (queue.length > 0) {
    const cur = queue.shift();
    for (const edge of reverseIndex.get(cur.rel) ?? []) {
      if (edge.from === file) continue;
      const hit = matchEdgeForSymbol(edge, cur.trackedName, cur.allowDefault, symbol);
      if (!hit.matched) continue;

      recordImporter({
        rel: edge.from,
        kind: edge.kind,
        line: edge.line,
        via: cur.via,
        aliases: [...new Set(hit.aliases)],
      });

      const matcher = getOrCreateMatcher(fileMatchers, edge.from);
      if (edge.line != null) matcher.importLines.add(edge.line);
      if (edge.kind !== "reexport") {
        for (const name of hit.localNames) matcher.directNames.add(name);
        for (const nsMem of hit.namespaceMembers) matcher.namespaceMembers.push(nsMem);
      } else if (cur.depth < MAX_REEXPORT_DEPTH) {
        for (const nextName of hit.forwardNames) {
          const key = `${edge.from}\0${nextName}`;
          if (visited.has(key)) continue;
          visited.add(key);
          queue.push({
            rel: edge.from,
            trackedName: nextName,
            allowDefault: nextName === "default",
            via: edge.from,
            depth: cur.depth + 1,
          });
        }
      }
    }
  }

  importers.sort((a, b) => a.rel.localeCompare(b.rel) || (a.line ?? 0) - (b.line ?? 0));
  return { importers, fileMatchers };
}

/**
 * Find importers of `symbol` across the repo when `file` is omitted: collects
 * every file that imports `symbol` (including aliases and default/namespace
 * imports from files that define `symbol`).
 */
function collectRepoImportersForSymbol({ symbol, files, cache, reverseIndex }) {
  const importers = [];
  const seenImporter = new Set();
  const fileMatchers = new Map();

  // Defining files for `symbol` let us follow re-export chains and default/namespace imports.
  const defFiles = [];
  for (const rel of files) {
    const entry = cache.files[rel];
    if (entry?.symbols?.some((s) => s.name === symbol && DEF_KINDS.has(s.kind))) {
      defFiles.push(rel);
    }
  }

  const recordImporter = (imp) => {
    const key = `${imp.rel}\0${imp.kind}\0${imp.line ?? ""}\0${imp.via ?? ""}`;
    if (seenImporter.has(key)) return;
    seenImporter.add(key);
    importers.push(imp);
  };

  for (const defFile of defFiles) {
    const sub = collectFileImporters({ file: defFile, symbol, cache, reverseIndex });
    for (const imp of sub.importers) recordImporter(imp);
    for (const [rel, m] of sub.fileMatchers) {
      const target = getOrCreateMatcher(fileMatchers, rel);
      for (const name of m.directNames) target.directNames.add(name);
      for (const nsMem of m.namespaceMembers) target.namespaceMembers.push(nsMem);
      for (const ln of m.importLines) target.importLines.add(ln);
    }
  }

  // Also catch any direct named import of `symbol` whose source wasn't indexed as a defining file.
  for (const rel of files) {
    const entry = cache.files[rel];
    if (!entry || entry.symbolsDropped) continue;
    for (const rec of entry.imports ?? []) {
      const matched = (rec.names ?? []).filter((nm) => nm.imported === symbol);
      if (matched.length === 0) continue;
      const aliases = matched.filter((nm) => nm.local !== symbol).map((nm) => nm.local);
      recordImporter({
        rel,
        kind: rec.typeOnly ? "type" : "import",
        line: rec.line ?? null,
        via: null,
        aliases: [...new Set(aliases)],
      });
      const m = getOrCreateMatcher(fileMatchers, rel);
      if (rec.line != null) m.importLines.add(rec.line);
      for (const nm of matched) m.directNames.add(nm.local);
    }
  }

  importers.sort((a, b) => a.rel.localeCompare(b.rel) || (a.line ?? 0) - (b.line ?? 0));
  return { importers, fileMatchers };
}

/**
 * Scan one file's source text for whole-word references to any name in
 * `directNames` or `namespaceMembers`, skipping definition lines and import lines.
 * Returns `true` if `limit` was exceeded (truncated).
 */
function scanFileReferences({
  rel,
  text,
  entry,
  symbol,
  directNames,
  namespaceMembers,
  importLines,
  limit,
  refs,
}) {
  const lines = text.split(/\r?\n/);
  const skipLines = new Set();

  for (const s of entry?.symbols ?? []) {
    if (DEF_KINDS.has(s.kind) && directNames.has(s.name)) {
      skipLines.add(s.startLine);
    }
  }

  for (const ln of importLines) {
    skipLines.add(ln);
    const first = lines[ln - 1] ?? "";
    // Multi-line import/re-export block: skip lines until the closing `from` or `;`.
    if (!/\bfrom\b/.test(first) && !first.includes(";")) {
      const maxK = Math.min(lines.length, ln + MULTILINE_IMPORT_CAP);
      for (let k = ln; k < maxK; k++) {
        skipLines.add(k + 1);
        if (/\bfrom\b/.test(lines[k]) || lines[k].includes(";")) break;
      }
    }
  }

  const matchers = [];
  for (const name of directNames) {
    matchers.push({
      re: new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`),
      alias: name === symbol ? null : name,
    });
  }
  const seenNs = new Set();
  for (const { ns, member } of namespaceMembers) {
    const key = `${ns}.${member}`;
    if (seenNs.has(key)) continue;
    seenNs.add(key);
    matchers.push({
      re: new RegExp(
        `(?<![\\w$])${escapeRegExp(ns)}\\s*\\??\\.\\s*${escapeRegExp(member)}(?![\\w$])`,
      ),
      alias: key,
    });
  }
  if (matchers.length === 0) return false;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    if (skipLines.has(lineNo)) continue;
    const line = lines[i];
    for (const m of matchers) {
      if (!m.re.test(line)) continue;
      if (refs.length >= limit) return true;
      refs.push({
        rel,
        line: lineNo,
        text: line.trim().slice(0, LINE_TEXT_CAP),
        alias: m.alias,
      });
      break;
    }
  }
  return false;
}

/**
 * Find importers of `file` and/or call-site references to `symbol`.
 *
 * @param {object} opts
 * @param {string} [opts.symbol]   symbol name to trace call sites for
 * @param {string} [opts.file]     repo-relative file to find importers of (and scope symbol lookup)
 * @param {object} opts.cache      code-search cache object
 * @param {{ resolve: (spec: string, fromRel: string) => object }} opts.graph
 * @param {(rel: string) => Promise<string | null>} opts.readFile
 * @param {number} [opts.limit]    maximum importers/references to return (default 50, max 200)
 * @returns {Promise<{
 *   importers: Array<{ rel: string, kind: string, line: number | null, via: string | null, aliases: string[] }>,
 *   references: Array<{ rel: string, line: number, text: string, alias: string | null }>,
 *   truncated: boolean,
 *   note: string | null,
 * }>}
 */
export async function findReferences({ symbol, file, cache, graph, readFile, limit } = {}) {
  const cleanSymbol = typeof symbol === "string" ? symbol.trim() : "";
  const cleanFile = typeof file === "string" ? file.trim() : "";
  const cap = clampLimit(limit);

  if (!cleanSymbol && !cleanFile) {
    return {
      importers: [],
      references: [],
      truncated: false,
      note: "provide symbol, file, or both",
    };
  }

  const allFiles = Object.keys(cache?.files ?? {}).sort();
  const notes = [];

  if (cleanFile && !cache?.files?.[cleanFile]) {
    return {
      importers: [],
      references: [],
      truncated: false,
      note: `file "${cleanFile}" not found in the inventory`,
    };
  }

  const reverseIndex = buildReverseIndex(allFiles, cache, graph);
  let importers = [];
  let references = [];
  let truncated = false;

  if (cleanFile) {
    const collected = collectFileImporters({
      file: cleanFile,
      symbol: cleanSymbol || null,
      cache,
      reverseIndex,
    });
    importers = collected.importers;

    if (cleanSymbol) {
      // Scan the defining file itself (for internal callers) plus every importing file.
      const scanOrder = [
        cleanFile,
        ...[...collected.fileMatchers.keys()].filter((r) => r !== cleanFile).sort(),
      ];
      for (const rel of scanOrder) {
        const entry = cache.files[rel];
        if (!entry || isBinaryFile(rel) || (entry.size ?? 0) > MAX_FILE_BYTES) continue;
        const text = await readFile(rel);
        if (text == null) continue;
        const m = collected.fileMatchers.get(rel);
        const directNames =
          rel === cleanFile ? new Set([cleanSymbol]) : (m?.directNames ?? new Set());
        const namespaceMembers = rel === cleanFile ? [] : (m?.namespaceMembers ?? []);
        const importLines = rel === cleanFile ? new Set() : (m?.importLines ?? new Set());
        if (directNames.size === 0 && namespaceMembers.length === 0) continue;
        const hitCap = scanFileReferences({
          rel,
          text,
          entry,
          symbol: cleanSymbol,
          directNames,
          namespaceMembers,
          importLines,
          limit: cap,
          refs: references,
        });
        if (hitCap) {
          truncated = true;
          break;
        }
      }
    }
  } else {
    // Symbol only: scan across the repo, honouring aliased imports where known.
    const collected = collectRepoImportersForSymbol({
      symbol: cleanSymbol,
      files: allFiles,
      cache,
      reverseIndex,
    });
    importers = collected.importers;

    let scanned = 0;
    for (const rel of allFiles) {
      if (scanned >= MAX_SCAN_FILES) {
        truncated = true;
        break;
      }
      const entry = cache.files[rel];
      if (!entry || isBinaryFile(rel) || (entry.size ?? 0) > MAX_FILE_BYTES) continue;
      scanned++;
      const text = await readFile(rel);
      if (text == null) continue;

      const m = collected.fileMatchers.get(rel);
      const directNames =
        m && (m.directNames.size > 0 || m.namespaceMembers.length > 0)
          ? m.directNames
          : new Set([cleanSymbol]);
      const namespaceMembers = m?.namespaceMembers ?? [];
      const importLines = m?.importLines ?? new Set();

      const hitCap = scanFileReferences({
        rel,
        text,
        entry,
        symbol: cleanSymbol,
        directNames,
        namespaceMembers,
        importLines,
        limit: cap,
        refs: references,
      });
      if (hitCap) {
        truncated = true;
        break;
      }
    }
  }

  if (importers.length > cap) {
    notes.push(`showing ${cap} of ${importers.length} importers`);
    importers = importers.slice(0, cap);
    truncated = true;
  }

  if (cleanSymbol && importers.length === 0 && references.length === 0) {
    const suggestions = suggestSymbols(cleanSymbol.toLowerCase(), allFiles, cache);
    if (suggestions.length > 0) {
      notes.push(`no references found — did you mean: ${suggestions.join(", ")}?`);
    }
  }

  return {
    importers,
    references,
    truncated,
    note: notes.length > 0 ? notes.join("; ") : null,
  };
}
