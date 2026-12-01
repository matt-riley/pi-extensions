// import-graph-polyglot.mjs — lightweight zero-dep import extraction and
// resolution for Go, Python, and Rust files.
//
// Used by shared/import-graph.mjs so collectEdges() and graph.resolve() can
// follow imports in polyglot repositories without external parsers.

const POLYGLOT_EXT = /\.(go|py|rs)$/;

export function isPolyglotFile(rel) {
  return POLYGLOT_EXT.test(rel);
}

function dirName(rel) {
  const idx = rel.lastIndexOf("/");
  return idx < 0 ? "" : rel.slice(0, idx);
}

function joinDir(dir, sub) {
  if (!dir) return sub;
  if (!sub) return dir;
  return `${dir}/${sub}`;
}

/**
 * Load module paths from every `go.mod` in the repository (root or nested).
 * @returns {Promise<Map<string, string>>} dir ("" for root) → module path
 */
export async function loadGoModMap({ files, readFile }) {
  const map = new Map();
  const candidates = new Set();
  for (const rel of files) {
    if (rel === "go.mod" || rel.endsWith("/go.mod")) candidates.add(rel);
  }
  candidates.add("go.mod");

  for (const rel of candidates) {
    let text;
    try {
      text = await readFile(rel);
    } catch {
      continue;
    }
    if (typeof text !== "string") continue;
    const match = text.match(/^\s*module\s+(?:"([^"]+)"|(\S+))/m);
    const modPath = match?.[1] ?? match?.[2];
    if (modPath) map.set(dirName(rel), modPath);
  }
  return map;
}

/**
 * Strip `//` and `/* ... *\/` comments while keeping every `\n` so line numbers
 * remain exact. Respects double-quoted and backtick string literals.
 */
function stripCLikeComments(text, { backtickStrings = false, nestedBlock = false } = {}) {
  let out = "";
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      while (i < len && text[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      out += "  ";
      i += 2;
      while (i < len && depth > 0) {
        if (nestedBlock && text[i] === "/" && text[i + 1] === "*") {
          depth += 1;
          out += "  ";
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          depth -= 1;
          out += "  ";
          i += 2;
        } else {
          out += text[i] === "\n" ? "\n" : " ";
          i += 1;
        }
      }
      continue;
    }
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < len) {
        const c = text[i];
        out += c;
        i += 1;
        if (c === "\\" && i < len) {
          out += text[i];
          i += 1;
        } else if (c === '"') {
          break;
        }
      }
      continue;
    }
    if (backtickStrings && ch === "`") {
      out += ch;
      i += 1;
      while (i < len) {
        const c = text[i];
        out += c;
        i += 1;
        if (c === "`") break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Extract Go imports (`import "x"` and `import ( ... )`) with 1-based lines. */
function extractGoImports(text) {
  const clean = stripCLikeComments(text, { backtickStrings: true });
  const lines = clean.split("\n");
  const imports = [];
  let inBlock = false;

  const parseSpec = (segment) => {
    const m = segment.match(/^\s*(?:[.\w_]+\s+)?(?:"([^"]+)"|`([^`]+)`)/);
    return m ? (m[1] ?? m[2]) : null;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];
    if (inBlock) {
      const closeAt = line.indexOf(")");
      const body = closeAt >= 0 ? line.slice(0, closeAt) : line;
      const spec = parseSpec(body);
      if (spec) imports.push({ source: spec, line: lineNo, typeOnly: false });
      if (closeAt >= 0) inBlock = false;
      continue;
    }

    const blockStart = line.match(/^\s*import\s*\((.*)$/);
    if (blockStart) {
      const rest = blockStart[1];
      const closeAt = rest.indexOf(")");
      const body = closeAt >= 0 ? rest.slice(0, closeAt) : rest;
      const spec = parseSpec(body);
      if (spec) imports.push({ source: spec, line: lineNo, typeOnly: false });
      if (closeAt < 0) inBlock = true;
      continue;
    }

    const single = line.match(/^\s*import\s+(?:[.\w_]+\s+)?(?:"([^"]+)"|`([^`]+)`)/);
    if (single) {
      const spec = single[1] ?? single[2];
      if (spec) imports.push({ source: spec, line: lineNo, typeOnly: false });
    }
  }
  return imports;
}

/**
 * Strip Python triple-quoted strings and `#` comments while preserving `\n` so
 * line numbers remain exact.
 */
function stripPythonCommentsAndTripleStrings(text) {
  let out = "";
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if ((ch === '"' || ch === "'") && text[i + 1] === ch && text[i + 2] === ch) {
      const quote = ch + ch + ch;
      out += "   ";
      i += 3;
      while (i < len) {
        if (text[i] === "\\" && i + 1 < len) {
          out += text[i + 1] === "\n" ? " \n" : "  ";
          i += 2;
        } else if (text.slice(i, i + 3) === quote) {
          out += "   ";
          i += 3;
          break;
        } else {
          out += text[i] === "\n" ? "\n" : " ";
          i += 1;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += " ";
      i += 1;
      while (i < len && text[i] !== "\n") {
        if (text[i] === "\\" && i + 1 < len) {
          out += text[i + 1] === "\n" ? " \n" : "  ";
          i += 2;
        } else if (text[i] === quote) {
          out += " ";
          i += 1;
          break;
        } else {
          out += " ";
          i += 1;
        }
      }
      continue;
    }
    if (ch === "#") {
      while (i < len && text[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Extract Python `import ...` and `from ... import ...` with 1-based lines. */
function extractPythonImports(text) {
  const clean = stripPythonCommentsAndTripleStrings(text);
  const lines = clean.split("\n");
  const imports = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    let stmt = lines[idx];

    // Join explicit backslash continuations and parenthesized import lists.
    while (stmt.trimEnd().endsWith("\\") && idx + 1 < lines.length) {
      idx += 1;
      stmt = `${stmt.trimEnd().slice(0, -1)} ${lines[idx]}`;
    }
    if (/^\s*from\s+\S+\s+import\s*\(/.test(stmt) && !stmt.includes(")")) {
      while (idx + 1 < lines.length && !stmt.includes(")")) {
        idx += 1;
        stmt = `${stmt} ${lines[idx]}`;
      }
    }

    const fromMatch = stmt.match(
      /^\s*from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/,
    );
    if (fromMatch) {
      const mod = fromMatch[1];
      const tail = fromMatch[2].replace(/[()]/g, "").trim();
      if (/^\.+$/.test(mod)) {
        // `from . import a, b` -> resolve `.:a`, `.:b` (module or symbol in `__init__.py`)
        const names = tail
          .split(",")
          .map((part) =>
            part
              .trim()
              .split(/\s+as\s+/)[0]
              .trim(),
          )
          .filter(Boolean);
        for (const name of names) {
          const spec = name === "*" ? mod : `${mod}:${name}`;
          imports.push({ source: spec, line: lineNo, typeOnly: false });
        }
      } else {
        imports.push({ source: mod, line: lineNo, typeOnly: false });
      }
      continue;
    }

    const importMatch = stmt.match(/^\s*import\s+(.+)$/);
    if (importMatch) {
      const parts = importMatch[1]
        .split(",")
        .map((part) =>
          part
            .trim()
            .split(/\s+as\s+/)[0]
            .trim(),
        )
        .filter((name) => /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name));
      for (const name of parts) {
        imports.push({ source: name, line: lineNo, typeOnly: false });
      }
    }
  }
  return imports;
}

/** Expand a Rust `use` path tree (e.g. `crate::a::{b, c::{self, d}}`) to paths. */
function expandRustUseTree(expr) {
  const cleaned = expr.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const braceOpen = cleaned.indexOf("{");
  if (braceOpen < 0) {
    const base = cleaned
      .split(/\s+as\s+/)[0]
      .replace(/^::/, "")
      .replace(/::\*$/, "")
      .trim();
    return base ? [base] : [];
  }

  // Find the matching closing brace for the first `{`.
  let depth = 0;
  let braceClose = -1;
  for (let i = braceOpen; i < cleaned.length; i += 1) {
    if (cleaned[i] === "{") depth += 1;
    else if (cleaned[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        braceClose = i;
        break;
      }
    }
  }
  if (braceClose < 0) return [];

  const prefix = cleaned.slice(0, braceOpen).replace(/^::/, "").replace(/::$/, "").trim();
  const inner = cleaned.slice(braceOpen + 1, braceClose);

  // Split inner by top-level commas.
  const items = [];
  let start = 0;
  let d = 0;
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "{") d += 1;
    else if (inner[i] === "}") d -= 1;
    else if (inner[i] === "," && d === 0) {
      items.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  items.push(inner.slice(start).trim());

  const out = [];
  for (const item of items) {
    if (!item) continue;
    for (const sub of expandRustUseTree(item)) {
      if (sub === "self") {
        if (prefix) out.push(prefix);
      } else if (prefix) {
        out.push(`${prefix}::${sub}`);
      } else {
        out.push(sub);
      }
    }
  }
  return out;
}

function lineAtOffset(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/** Extract Rust `mod foo;` and `use ...;` statements with 1-based line numbers. */
function extractRustImports(text) {
  const clean = stripCLikeComments(text, { nestedBlock: true });
  const imports = [];

  const modRe = /(?:^|[;{}])\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm;
  let match;
  while ((match = modRe.exec(clean)) !== null) {
    const kwOffset = clean.indexOf("mod", match.index);
    imports.push({
      source: `mod::${match[1]}`,
      line: lineAtOffset(clean, kwOffset >= 0 ? kwOffset : match.index),
      typeOnly: false,
    });
  }

  const useRe = /(?:^|[;{}])\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([^;]+);/gm;
  while ((match = useRe.exec(clean)) !== null) {
    const kwOffset = clean.indexOf("use", match.index);
    const line = lineAtOffset(clean, kwOffset >= 0 ? kwOffset : match.index);
    for (const path of expandRustUseTree(match[1])) {
      imports.push({ source: path, line, typeOnly: false });
    }
  }

  imports.sort((a, b) => a.line - b.line);
  return imports;
}

/**
 * Parse imports from a Go, Python, or Rust file in the same shape as
 * `parseTsSource` (`{ imports, reexports, dynamicImports }`).
 */
export function parsePolyglotSource(text, rel) {
  let imports = [];
  if (rel.endsWith(".go")) imports = extractGoImports(text);
  else if (rel.endsWith(".py")) imports = extractPythonImports(text);
  else if (rel.endsWith(".rs")) imports = extractRustImports(text);
  return { imports, reexports: [], dynamicImports: [] };
}

function resolveGoSpecifier(spec, fromRel, { fileSet, goModMap }) {
  // Find nearest enclosing go.mod for fromRel.
  let modDir = null;
  let modPath = null;
  if (goModMap && goModMap.size > 0) {
    for (let dir = dirName(fromRel); ; dir = dirName(dir)) {
      if (goModMap.has(dir)) {
        modDir = dir;
        modPath = goModMap.get(dir);
        break;
      }
      if (dir === "") break;
    }
  }
  if (!modPath) return { type: "external", pkg: spec };
  if (spec !== modPath && !spec.startsWith(`${modPath}/`)) {
    return { type: "external", pkg: spec };
  }

  const subDir = spec === modPath ? "" : spec.slice(modPath.length + 1);
  const pkgDir = joinDir(modDir, subDir);
  const candidates = [];
  for (const rel of fileSet) {
    if (!rel.endsWith(".go") || rel.endsWith("_test.go")) continue;
    if (dirName(rel) === pkgDir) candidates.push(rel);
  }
  if (candidates.length === 0) {
    return {
      type: "unresolved",
      reason: `no Go package files in "${pkgDir || "."}" for "${spec}"`,
    };
  }
  candidates.sort();
  const baseName = pkgDir ? `${pkgDir.split("/").pop()}.go` : null;
  const preferred = baseName ? candidates.find((c) => c === joinDir(pkgDir, baseName)) : null;
  return { type: "file", rel: preferred ?? candidates[0] };
}

function probePythonModule(basePath, fileSet) {
  if (!basePath) {
    if (fileSet.has("__init__.py")) return "__init__.py";
    return null;
  }
  if (fileSet.has(`${basePath}.py`)) return `${basePath}.py`;
  if (fileSet.has(`${basePath}/__init__.py`)) return `${basePath}/__init__.py`;
  return null;
}

function resolvePythonSpecifier(spec, fromRel, { fileSet }) {
  if (spec.startsWith(".")) {
    let dots = 0;
    while (dots < spec.length && spec[dots] === ".") dots += 1;
    let rest = spec.slice(dots);
    const allowInitFallback = rest.startsWith(":");
    if (allowInitFallback) rest = rest.slice(1);
    const parts = dirName(fromRel).split("/").filter(Boolean);
    const climb = dots - 1;
    if (climb > parts.length) {
      return { type: "unresolved", reason: `"${spec}" climbs above the repository root` };
    }
    const baseParts = parts.slice(0, parts.length - climb);
    const relParts = rest ? rest.split(".").filter(Boolean) : [];
    const target = [...baseParts, ...relParts].join("/");
    const hit = probePythonModule(target, fileSet);
    if (hit) return { type: "file", rel: hit };
    // `from . import symbol` where `symbol` lives in `__init__.py` of the package.
    if (allowInitFallback) {
      const parentInit = probePythonModule(baseParts.join("/"), fileSet);
      if (parentInit) return { type: "file", rel: parentInit };
    }
    return { type: "unresolved", reason: `no local Python module for "${spec}" (from ${fromRel})` };
  }

  const modPath = spec.replaceAll(".", "/");
  const hit = probePythonModule(modPath, fileSet) ?? probePythonModule(`src/${modPath}`, fileSet);
  if (hit) return { type: "file", rel: hit };
  const pkg = spec.split(".")[0];
  return { type: "external", pkg };
}

function findRustCrateRoot(fromRel, fileSet) {
  for (let dir = dirName(fromRel); ; dir = dirName(dir)) {
    const lib = joinDir(dir, "lib.rs");
    const main = joinDir(dir, "main.rs");
    if (fileSet.has(lib) || fileSet.has(main)) return dir;
    const cargo = joinDir(dir, "Cargo.toml");
    if (fileSet.has(cargo)) {
      const srcDir = joinDir(dir, "src");
      if (fileSet.has(joinDir(srcDir, "lib.rs")) || fileSet.has(joinDir(srcDir, "main.rs"))) {
        return srcDir;
      }
      return srcDir;
    }
    if (dir === "") break;
  }
  if (fileSet.has("src/lib.rs") || fileSet.has("src/main.rs")) return "src";
  return "";
}

function probeRustModule(baseDir, segments, fileSet) {
  // Longest module prefix first: trailing segments may be item names (struct/fn/const).
  for (let len = segments.length; len >= 1; len -= 1) {
    const sub = segments.slice(0, len).join("/");
    const full = joinDir(baseDir, sub);
    if (fileSet.has(`${full}.rs`)) return `${full}.rs`;
    if (fileSet.has(`${full}/mod.rs`)) return `${full}/mod.rs`;
  }
  return null;
}

function resolveRustSpecifier(spec, fromRel, { fileSet }) {
  const isModRoot = /(^|\/)(mod|lib|main)\.rs$/.test(fromRel);

  if (spec.startsWith("mod::")) {
    const name = spec.slice("mod::".length);
    const baseDir = isModRoot ? dirName(fromRel) : fromRel.replace(/\.rs$/, "");
    const hit = probeRustModule(baseDir, [name], fileSet);
    if (hit) return { type: "file", rel: hit };
    return {
      type: "unresolved",
      reason: `no Rust module file for "mod ${name};" (from ${fromRel})`,
    };
  }

  if (spec === "crate" || spec.startsWith("crate::")) {
    const crateRoot = findRustCrateRoot(fromRel, fileSet);
    const segments =
      spec === "crate" ? [] : spec.slice("crate::".length).split("::").filter(Boolean);
    const hit = probeRustModule(crateRoot, segments, fileSet);
    if (hit) return { type: "file", rel: hit };
    if (segments.length <= 1) {
      for (const rootFile of ["lib.rs", "main.rs"]) {
        const candidate = joinDir(crateRoot, rootFile);
        if (fileSet.has(candidate)) return { type: "file", rel: candidate };
      }
    }
    return { type: "unresolved", reason: `no Rust module for "${spec}" (from ${fromRel})` };
  }

  if (spec === "self" || spec.startsWith("self::")) {
    const baseDir = isModRoot ? dirName(fromRel) : fromRel.replace(/\.rs$/, "");
    const segments = spec === "self" ? [] : spec.slice("self::".length).split("::").filter(Boolean);
    const hit = probeRustModule(baseDir, segments, fileSet);
    if (hit) return { type: "file", rel: hit };
    return { type: "unresolved", reason: `no Rust module for "${spec}" (from ${fromRel})` };
  }

  if (spec === "super" || spec.startsWith("super::")) {
    const parts = spec.split("::").filter(Boolean);
    let supers = 0;
    while (supers < parts.length && parts[supers] === "super") supers += 1;
    const rest = parts.slice(supers);
    const dirParts = dirName(fromRel).split("/").filter(Boolean);
    const climb = isModRoot ? supers : supers - 1;
    if (climb > dirParts.length) {
      return { type: "unresolved", reason: `"${spec}" climbs above the repository root` };
    }
    const baseDir = dirParts.slice(0, dirParts.length - climb).join("/");
    const hit = probeRustModule(baseDir, rest, fileSet);
    if (hit) return { type: "file", rel: hit };
    for (const rootFile of ["mod.rs", "lib.rs", "main.rs"]) {
      const candidate = joinDir(baseDir, rootFile);
      if (fileSet.has(candidate)) return { type: "file", rel: candidate };
    }
    return { type: "unresolved", reason: `no Rust module for "${spec}" (from ${fromRel})` };
  }

  const pkg = spec.split("::")[0];
  return { type: "external", pkg };
}

/** Resolve a Go, Python, or Rust specifier against the repository file set. */
export function resolvePolyglotSpecifier(spec, fromRel, { fileSet, goModMap }) {
  if (fromRel.endsWith(".go")) return resolveGoSpecifier(spec, fromRel, { fileSet, goModMap });
  if (fromRel.endsWith(".py")) return resolvePythonSpecifier(spec, fromRel, { fileSet });
  if (fromRel.endsWith(".rs")) return resolveRustSpecifier(spec, fromRel, { fileSet });
  return null;
}
