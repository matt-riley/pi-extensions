// import-graph.mjs — how a repository's modules point at each other.
//
// One place that knows how a specifier becomes a file: relative paths with
// extension and index probing (including TypeScript ESM `.js` → `.ts` remapping),
// tsconfig/jsconfig `extends` + multi-target `paths` aliases, package.json
// `exports`/`main`/`#imports`, workspace package names (package.json `workspaces`
// and `pnpm-workspace.yaml`), and lightweight Go/Python/Rust import resolution.
// Bare specifiers that are not workspace members are reported as external;
// node_modules is never looked into.
//
// Pure: file existence is checked against the file list it is given, and the
// few files it needs to read (tsconfig.json, package.json, pnpm-workspace.yaml,
// go.mod and workspace member manifests) come through an injected `readFile`.

import {
  collectExportTargets,
  dirName,
  joinRepoPath,
  loadPackageJsonMap,
  loadTsconfig,
  loadWorkspaceMap,
  matchPackageMap,
} from "./import-graph-config.mjs";
import {
  isPolyglotFile,
  loadGoModMap,
  parsePolyglotSource,
  resolvePolyglotSpecifier,
} from "./import-graph-polyglot.mjs";

const EXT_PROBE = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".d.ts"];

const TS_ESM_REMAP = [
  [".js", [".ts", ".tsx", ".d.ts"]],
  [".jsx", [".tsx", ".ts", ".d.ts"]],
  [".mjs", [".mts", ".d.mts"]],
  [".cjs", [".cts", ".d.cts"]],
];

/** Probe a repo-relative path against `fileSet`, including TS ESM `.js` → `.ts` remapping. */
function probeFile(base, fileSet) {
  if (fileSet.has(base)) return base;
  for (const [fromExt, toExts] of TS_ESM_REMAP) {
    if (base.endsWith(fromExt)) {
      const stem = base.slice(0, -fromExt.length);
      for (const ext of toExts) {
        if (fileSet.has(stem + ext)) return stem + ext;
      }
      break;
    }
  }
  for (const ext of EXT_PROBE) {
    if (!ext) continue;
    if (fileSet.has(base + ext)) return base + ext;
  }
  for (const ext of EXT_PROBE) {
    if (fileSet.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
  }
  return null;
}

function splitBareSpecifier(raw) {
  const parts = raw.split("/");
  if (raw.startsWith("@")) {
    if (parts.length < 2) return { pkgName: raw, subpath: "." };
    const pkgName = `${parts[0]}/${parts[1]}`;
    const subpath = parts.length > 2 ? `./${parts.slice(2).join("/")}` : ".";
    return { pkgName, subpath };
  }
  const pkgName = parts[0];
  const subpath = parts.length > 1 ? `./${parts.slice(1).join("/")}` : ".";
  return { pkgName, subpath };
}

function resolvePackageEntry(pkg, dir, subpath, raw, fileSet) {
  const probeTarget = (target) => {
    const joined = joinRepoPath(dir, target);
    return joined ? probeFile(joined, fileSet) : null;
  };

  if (pkg && pkg.exports !== undefined && pkg.exports !== null) {
    const exp = pkg.exports;
    let targets = null;
    if (typeof exp === "string") {
      if (subpath === ".") targets = [exp];
    } else if (Array.isArray(exp)) {
      if (subpath === ".") targets = collectExportTargets(exp);
    } else if (typeof exp === "object") {
      const keys = Object.keys(exp);
      const isSubpathMap = keys.some((k) => k.startsWith("."));
      if (isSubpathMap) {
        const res = matchPackageMap(exp, subpath);
        if (res.matched) targets = res.targets;
      } else if (subpath === ".") {
        targets = collectExportTargets(exp);
      }
    }

    if (targets) {
      for (const target of targets) {
        const hit = probeTarget(target);
        if (hit) return { type: "file", rel: hit };
      }
    }
    if (subpath !== ".") {
      return {
        type: "unresolved",
        reason: `workspace member "${raw}" has no resolvable export for "${subpath}"`,
      };
    }
  }

  if (subpath === ".") {
    if (pkg && typeof pkg.main === "string" && pkg.main) {
      const mainHit = probeTarget(pkg.main);
      if (mainHit) return { type: "file", rel: mainHit };
    }
    const entry = probeFile(`${dir}/src/index`, fileSet);
    if (entry) return { type: "file", rel: entry };
    const entry2 = probeFile(`${dir}/index`, fileSet);
    if (entry2) return { type: "file", rel: entry2 };
    const pkgEntry = probeFile(`${dir}/package.json`, fileSet);
    if (pkgEntry && fileSet.has(pkgEntry)) {
      return { type: "file", rel: pkgEntry }; // caller may read main/types
    }
    return { type: "unresolved", reason: `workspace member "${raw}" has no resolvable entry` };
  }

  const subHit = probeTarget(subpath);
  if (subHit) return { type: "file", rel: subHit };
  return { type: "unresolved", reason: `workspace member "${raw}" has no file for "${subpath}"` };
}

/**
 * Resolve a module specifier to a repo-relative file, probing extensions and
 * index files against the file set.
 * @returns {{ type: "file", rel: string } | { type: "external", pkg: string } | { type: "unresolved", reason: string }}
 */
function resolveSpecifier(
  spec,
  fromRel,
  { fileSet, tsconfig, workspaceMap, pkgJsonMap, goModMap },
) {
  const raw = String(spec ?? "");
  if (!raw) return { type: "unresolved", reason: "empty specifier" };

  if (isPolyglotFile(fromRel)) {
    const poly = resolvePolyglotSpecifier(raw, fromRel, { fileSet, goModMap });
    if (poly) return poly;
  }

  // Relative specifier
  if (raw.startsWith("./") || raw.startsWith("../")) {
    const joined = joinRepoPath(dirName(fromRel), raw);
    if (joined === null) {
      return { type: "unresolved", reason: `"${raw}" climbs above the repository root` };
    }
    const hit = probeFile(joined, fileSet);
    if (hit) return { type: "file", rel: hit };
    return { type: "unresolved", reason: `no local file for "${raw}" (probed from ${fromRel})` };
  }

  // Node.js package.json `#subpath` imports (nearest enclosing package.json).
  if (raw.startsWith("#") && pkgJsonMap && pkgJsonMap.size > 0) {
    for (let dir = dirName(fromRel); ; dir = dirName(dir)) {
      const pkg = pkgJsonMap.get(dir);
      if (pkg && pkg.imports && typeof pkg.imports === "object") {
        const res = matchPackageMap(pkg.imports, raw);
        if (res.matched) {
          for (const target of res.targets) {
            if (target.startsWith("./") || target.startsWith("../")) {
              const joined = joinRepoPath(dir, target);
              if (joined) {
                const hit = probeFile(joined, fileSet);
                if (hit) return { type: "file", rel: hit };
              }
            } else if (target) {
              const { pkgName, subpath } = splitBareSpecifier(target);
              if (workspaceMap?.has(pkgName)) {
                const ws = workspaceMap.get(pkgName);
                return resolvePackageEntry(ws.pkg, ws.dir, subpath, target, fileSet);
              }
              return { type: "external", pkg: pkgName };
            }
          }
          return {
            type: "unresolved",
            reason: `subpath import "${raw}" matched package.json imports but no file`,
          };
        }
        break;
      }
      if (dir === "") break;
    }
  }

  // tsconfig/jsconfig path alias (@/lib/x, ~/foo, lib/*) — try entries from
  // longest prefix to shortest, probing every target in `targets[0..n]`.
  let aliasMatched = false;
  if (tsconfig) {
    const entries = [...tsconfig.entries].sort(
      (a, b) => b.pattern.replace(/\*$/, "").length - a.pattern.replace(/\*$/, "").length,
    );
    for (const { pattern, targets } of entries) {
      let star = null;
      if (pattern.endsWith("*") && raw.startsWith(pattern.slice(0, -1))) {
        star = raw.slice(pattern.length - 1);
      } else if (pattern !== raw) {
        continue;
      }
      aliasMatched = true;
      for (const target of targets) {
        let rel;
        if (star !== null) {
          const at = target.indexOf("*");
          rel = at < 0 ? target : target.slice(0, at) + star + target.slice(at + 1);
        } else {
          rel = target;
        }
        rel = rel.replace(/\/+/g, "/");
        const hit = probeFile(rel, fileSet);
        if (hit) return { type: "file", rel: hit };
      }
    }
  }

  // Workspace package name (including subpaths like `@scope/pkg/utils`)
  const { pkgName, subpath } = splitBareSpecifier(raw);
  if (workspaceMap?.has(pkgName)) {
    const { dir, pkg } = workspaceMap.get(pkgName);
    return resolvePackageEntry(pkg, dir, subpath, raw, fileSet);
  }

  // Self-referencing root package.json when `exports` is declared
  const rootPkg = pkgJsonMap?.get("");
  if (rootPkg && typeof rootPkg.name === "string" && rootPkg.name === pkgName && rootPkg.exports) {
    return resolvePackageEntry(rootPkg, "", subpath, raw, fileSet);
  }

  // A paths pattern claimed it but no file backs it: a broken alias, not a package.
  if (aliasMatched)
    return { type: "unresolved", reason: `alias "${raw}" matches a paths entry but no file` };

  // Bare specifier not in workspaces → external
  return { type: "external", pkg: pkgName };
}

/**
 * The import graph of a repository: a resolver for its specifiers.
 *
 * @param {{ files: string[], readFile: (rel: string) => Promise<string | null> }} opts
 *   `files` is every repo-relative path; `readFile` returns a file's text or null.
 * @returns {Promise<{
 *   files: Set<string>,
 *   resolve: (spec: string, fromRel: string) =>
 *     { type: "file", rel: string } | { type: "external", pkg: string } | { type: "unresolved", reason: string },
 * }>}
 */
export async function loadImportGraph({ files, readFile }) {
  const fileSet = new Set(files);
  const tsconfig = await loadTsconfig(readFile);
  const pkgJsonMap = await loadPackageJsonMap({ files, readFile });
  const workspaceMap = await loadWorkspaceMap({ files, readFile, pkgJsonMap });
  const goModMap = await loadGoModMap({ files, readFile });
  return {
    files: fileSet,
    resolve: (spec, fromRel) =>
      resolveSpecifier(spec, fromRel, { fileSet, tsconfig, workspaceMap, pkgJsonMap, goModMap }),
  };
}

const DEFAULT_MAX_FILES = 5_000;
const DEFAULT_MAX_BYTES = 1_000_000;

/**
 * Every import edge in the repository, plus an honest list of what could not be
 * followed. Nothing here is guessed: an import that cannot be turned into a file
 * is reported, not dropped.
 *
 * `parse(text, rel)` is injected for TS/JS files (code-search's `parseTsSource`
 * fits) and returns `{ imports, reexports, dynamicImports }`. Go (`.go`),
 * Python (`.py`), and Rust (`.rs`) files are parsed directly by the built-in
 * lightweight polyglot extractor. Each edge is `{ from, to, kind, line }` with
 * kind `static`, `type` (import type), `reexport` or `dynamic` (a literal
 * `import("./x")`). Bare packages are external and not listed. `incomplete`
 * entries are `{ kind, file, line, detail }`, kind one of `dynamic-import`
 * (every `import()`; `literal` and `resolved` say whether it named a file and
 * whether that file was found), `unresolved`, `unreadable`, `too-large`,
 * `unparseable`, `file-cap`.
 *
 * Output order depends only on the file names and contents.
 *
 * @param {{
 *   graph: Awaited<ReturnType<typeof loadImportGraph>>,
 *   files: string[],
 *   readFile: (rel: string) => Promise<string | null>,
 *   parse?: (text: string, rel: string) => object,
 *   maxFiles?: number,
 *   maxBytes?: number,
 * }} opts
 */
export async function collectEdges({
  graph,
  files,
  readFile,
  parse,
  maxFiles = DEFAULT_MAX_FILES,
  maxBytes = DEFAULT_MAX_BYTES,
}) {
  const sorted = [...new Set(files)].sort();
  const scan = sorted.slice(0, maxFiles);
  const edges = [];
  const incomplete = [];

  for (const file of scan) {
    const text = await readFile(file).catch(() => null);
    if (text == null) {
      incomplete.push({ kind: "unreadable", file, line: null, detail: "could not be read" });
      continue;
    }
    if (text.length > maxBytes) {
      incomplete.push({
        kind: "too-large",
        file,
        line: null,
        detail: `${text.length} characters, over the ${maxBytes} limit`,
      });
      continue;
    }
    let parsed;
    try {
      parsed = isPolyglotFile(file) ? parsePolyglotSource(text, file) : parse(text, file);
    } catch (error) {
      incomplete.push({
        kind: "unparseable",
        file,
        line: null,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const found = [];
    const follow = (specifier, kind, line) => {
      const result = graph.resolve(specifier, file);
      if (result.type === "file") found.push({ edge: { from: file, to: result.rel, kind, line } });
      else if (result.type === "unresolved" && kind !== "dynamic") {
        found.push({ gap: { kind: "unresolved", file, line, detail: result.reason } });
      }
    };
    for (const record of parsed.imports ?? []) {
      if (record.source) follow(record.source, record.typeOnly ? "type" : "static", record.line);
    }
    for (const record of parsed.reexports ?? []) {
      if (record.source) follow(record.source, "reexport", record.line);
    }
    for (const dynamic of parsed.dynamicImports ?? []) {
      if (dynamic.specifier) follow(dynamic.specifier, "dynamic", dynamic.line);
      const target = dynamic.specifier ? graph.resolve(dynamic.specifier, file) : null;
      found.push({
        gap: {
          kind: "dynamic-import",
          file,
          line: dynamic.line,
          literal: Boolean(dynamic.specifier),
          resolved: target !== null && target.type !== "unresolved",
          detail: dynamic.specifier
            ? `import("${dynamic.specifier}")`
            : "import() with a computed argument",
        },
      });
    }
    found.sort((a, b) => (a.edge ?? a.gap).line - (b.edge ?? b.gap).line);
    for (const entry of found) {
      if (entry.edge) edges.push(entry.edge);
      else incomplete.push(entry.gap);
    }
  }

  const left = sorted.length - scan.length;
  if (left > 0) {
    incomplete.push({
      kind: "file-cap",
      file: null,
      line: null,
      detail: `${left} source files beyond the ${maxFiles} file limit were not read`,
    });
  }
  return { edges, incomplete, scanned: scan.length };
}

/** Edge kinds that exist when the program runs and load eagerly. */
const LOADING_KINDS = new Set(["static", "reexport"]);

/**
 * Import cycles, one closed shortest path per strongly connected component
 * (`[a, b, c, a]`), ordered by their smallest file. Type-only and dynamic
 * imports are left out: the first is erased and the second loads lazily, so
 * neither makes a load-time cycle. Iterative, so a long chain cannot overflow
 * the stack.
 *
 * @param {{ from: string, to: string, kind: string }[]} edges
 * @returns {string[][]}
 */
export function findCycles(edges) {
  const next = new Map();
  for (const { from, to, kind } of edges) {
    if (!LOADING_KINDS.has(kind)) continue;
    if (!next.has(from)) next.set(from, new Set());
    next.get(from).add(to);
    if (!next.has(to)) next.set(to, new Set());
  }
  const out = new Map([...next].map(([node, set]) => [node, [...set].sort()]));
  const nodes = [...out.keys()].sort();

  // Tarjan's strongly connected components, without recursion.
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const components = [];
  let counter = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work = [{ node: root, at: 0 }];
    index.set(root, counter);
    low.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const targets = out.get(frame.node);
      if (frame.at < targets.length) {
        const target = targets[frame.at];
        frame.at += 1;
        if (!index.has(target)) {
          index.set(target, counter);
          low.set(target, counter);
          counter += 1;
          stack.push(target);
          onStack.add(target);
          work.push({ node: target, at: 0 });
        } else if (onStack.has(target)) {
          low.set(frame.node, Math.min(low.get(frame.node), index.get(target)));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.node, Math.min(low.get(parent.node), low.get(frame.node)));
      if (low.get(frame.node) === index.get(frame.node)) {
        const component = [];
        let member;
        do {
          member = stack.pop();
          onStack.delete(member);
          component.push(member);
        } while (member !== frame.node);
        components.push(component);
      }
    }
  }

  const cycles = [];
  for (const component of components) {
    const start = component.reduce((a, b) => (a < b ? a : b));
    if (component.length === 1 && !out.get(start).includes(start)) continue;
    const members = new Set(component);
    // Breadth-first from the start back to itself: the shortest way round.
    const parent = new Map();
    let last = null;
    for (let frontier = [start]; frontier.length > 0 && last === null;) {
      const following = [];
      for (const node of frontier) {
        for (const target of out.get(node)) {
          if (!members.has(target)) continue;
          if (target === start) {
            last = node;
            break;
          }
          if (parent.has(target)) continue;
          parent.set(target, node);
          following.push(target);
        }
        if (last !== null) break;
      }
      frontier = following;
    }
    const way = [];
    for (let node = last; node !== start; node = parent.get(node)) way.push(node);
    cycles.push([start, ...way.toReversed(), start]);
  }
  return cycles.sort((a, b) => (a[0] < b[0] ? -1 : 1));
}
