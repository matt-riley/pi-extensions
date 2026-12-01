// import-graph-config.mjs — tsconfig/jsconfig `extends` + `paths` loader,
// package.json `exports`/`main`/`#imports` matcher, and workspace discovery
// (package.json `workspaces` + `pnpm-workspace.yaml`).

const EXPORT_CONDITION_ORDER = [
  "import",
  "module",
  "node",
  "default",
  "require",
  "browser",
  "types",
];

export function dirName(rel) {
  const idx = rel.lastIndexOf("/");
  return idx < 0 ? "" : rel.slice(0, idx);
}

/**
 * Join a repo-relative directory and a relative path, normalizing `.` and `..`.
 * Returns null if the path climbs above the repository root.
 */
export function joinRepoPath(baseDir, relPath) {
  const parts = baseDir ? baseDir.split("/").filter(Boolean) : [];
  for (const seg of String(relPath).split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

/** Parse JSON or JSONC (line/block comments and trailing commas, as in tsconfig.json). */
function parseJsonc(text) {
  try {
    return JSON.parse(text);
  } catch {
    let stripped = "";
    let i = 0;
    const len = text.length;
    while (i < len) {
      const ch = text[i];
      if (ch === '"') {
        stripped += ch;
        i += 1;
        while (i < len) {
          const c = text[i];
          stripped += c;
          i += 1;
          if (c === "\\" && i < len) {
            stripped += text[i];
            i += 1;
          } else if (c === '"') {
            break;
          }
        }
        continue;
      }
      if (ch === "/" && text[i + 1] === "/") {
        while (i < len && text[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "*") {
        i += 2;
        while (i < len && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
        i += 2;
        continue;
      }
      stripped += ch;
      i += 1;
    }
    const noTrailing = stripped.replace(/,\s*([}\]])/g, "$1");
    return JSON.parse(noTrailing);
  }
}

/**
 * Load tsconfig.json / jsconfig.json, following relative `extends` chains with
 * a cycle guard, and resolve `baseUrl` + multi-target `paths` entries into
 * repo-relative target templates.
 */
export async function loadTsconfig(readFile) {
  const readConfig = async (rel) => {
    try {
      const text = await readFile(rel);
      if (text == null) return null;
      const parsed = parseJsonc(text);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  };

  const resolveExtendsPath = async (extSpec, fromConfigRel) => {
    if (typeof extSpec !== "string") return null;
    if (!extSpec.startsWith("./") && !extSpec.startsWith("../")) return null;
    const joined = joinRepoPath(dirName(fromConfigRel), extSpec);
    if (!joined) return null;
    const candidates = joined.endsWith(".json")
      ? [joined]
      : [joined, `${joined}.json`, `${joined}/tsconfig.json`];
    for (const candidate of candidates) {
      const json = await readConfig(candidate);
      if (json) return { rel: candidate, json };
    }
    return null;
  };

  const loadChain = async (rel, json, visited) => {
    if (visited.has(rel)) return { baseUrlDir: null, paths: new Map() };
    visited.add(rel);

    let inheritedBaseUrlDir = null;
    const mergedPaths = new Map();

    const extField = json.extends;
    let extList = [];
    if (Array.isArray(extField)) extList = extField;
    else if (typeof extField === "string") extList = [extField];

    for (const extSpec of extList) {
      const parent = await resolveExtendsPath(extSpec, rel);
      if (!parent) continue;
      const parentResolved = await loadChain(parent.rel, parent.json, visited);
      if (parentResolved.baseUrlDir !== null) inheritedBaseUrlDir = parentResolved.baseUrlDir;
      for (const [pattern, targets] of parentResolved.paths) {
        mergedPaths.set(pattern, targets);
      }
    }

    const compiler = json.compilerOptions;
    const configDir = dirName(rel);
    let effectiveBaseUrlDir = inheritedBaseUrlDir;
    if (compiler && typeof compiler === "object" && typeof compiler.baseUrl === "string") {
      const resolvedBase = joinRepoPath(configDir, compiler.baseUrl);
      if (resolvedBase !== null) effectiveBaseUrlDir = resolvedBase;
    }

    if (
      compiler &&
      typeof compiler === "object" &&
      compiler.paths &&
      typeof compiler.paths === "object"
    ) {
      const pathRoot = effectiveBaseUrlDir ?? configDir;
      for (const [pattern, rawTargets] of Object.entries(compiler.paths)) {
        const list = Array.isArray(rawTargets) ? rawTargets : [rawTargets];
        const resolvedTargets = [];
        for (const t of list) {
          if (typeof t !== "string") continue;
          const rebased = joinRepoPath(pathRoot, t);
          if (rebased !== null) resolvedTargets.push(rebased);
        }
        if (resolvedTargets.length > 0) mergedPaths.set(pattern, resolvedTargets);
      }
    }

    visited.delete(rel);
    return { baseUrlDir: effectiveBaseUrlDir, paths: mergedPaths };
  };

  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const json = await readConfig(name);
    if (!json) continue;
    const { paths } = await loadChain(name, json, new Set());
    if (paths.size === 0) return null;
    const entries = [...paths.entries()].map(([pattern, targets]) => ({ pattern, targets }));
    return { entries };
  }
  return null;
}

/** Parse `packages:` globs from a `pnpm-workspace.yaml` file (zero-dep). */
function parsePnpmWorkspaceYaml(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  const patterns = [];
  const lines = text.split(/\r?\n/);
  let inPackages = false;

  const unquote = (raw) => {
    const trimmed = raw.trim();
    if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
      const quote = trimmed[0];
      const close = trimmed.indexOf(quote, 1);
      if (close > 0) return trimmed.slice(1, close);
    }
    const hash = trimmed.indexOf(" #");
    return (hash >= 0 ? trimmed.slice(0, hash) : trimmed).trim();
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (!inPackages) {
      const inline = rawLine.match(/^packages\s*:\s*\[(.*)\]\s*(?:#.*)?$/);
      if (inline) {
        for (const item of inline[1].split(",")) {
          const val = unquote(item);
          if (val) patterns.push(val);
        }
        return patterns;
      }
      if (/^packages\s*:\s*(?:#.*)?$/.test(rawLine)) {
        inPackages = true;
      }
      continue;
    }

    if (/^[A-Za-z0-9_-]+\s*:/.test(rawLine)) break;

    const itemMatch = rawLine.match(/^\s*-\s+(.+)$/);
    if (itemMatch) {
      const val = unquote(itemMatch[1]);
      if (val) patterns.push(val);
    }
  }
  return patterns;
}

/** Workspace glob (`packages/*`, `apps/**`) → dir-matching RegExp. */
function globToDirRegex(glob) {
  let body = String(glob).replace(/\/+$/, "");
  let out = "";
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === "*") {
      let j = i;
      while (j < body.length && body[j] === "*") j++;
      const count = j - i;
      if (count >= 2) out += ".*";
      else out += "[^/]+";
      i = j;
    } else if (c === "?") {
      out += "[^/]";
      i++;
    } else if (c === ".") {
      out += "\\.";
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return new RegExp(`^${out}$`);
}

/** Load every readable `package.json` in the repository keyed by its directory. */
export async function loadPackageJsonMap({ files, readFile }) {
  const map = new Map();
  const candidates = new Set(["package.json"]);
  for (const rel of files) {
    if (rel === "package.json" || rel.endsWith("/package.json")) candidates.add(rel);
  }
  for (const rel of candidates) {
    try {
      const text = await readFile(rel);
      if (text == null) continue;
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") map.set(dirName(rel), parsed);
    } catch {
      // skip unreadable or invalid package.json
    }
  }
  return map;
}

/**
 * Load the workspace name → `{ dir, pkg }` map from root package.json
 * `workspaces` and `pnpm-workspace.yaml`.
 * @returns {Promise<Map<string, { dir: string, pkg: object }>>}
 */
export async function loadWorkspaceMap({ files, readFile, pkgJsonMap }) {
  const map = new Map();
  const rootPkg = pkgJsonMap.get("") ?? null;
  const patterns = [];
  if (rootPkg && typeof rootPkg === "object" && rootPkg.workspaces) {
    if (Array.isArray(rootPkg.workspaces)) patterns.push(...rootPkg.workspaces);
    else if (Array.isArray(rootPkg.workspaces.packages)) {
      patterns.push(...rootPkg.workspaces.packages);
    }
  }

  try {
    const pnpmText = await readFile("pnpm-workspace.yaml");
    if (typeof pnpmText === "string") {
      patterns.push(...parsePnpmWorkspaceYaml(pnpmText));
    }
  } catch {
    // no pnpm-workspace.yaml
  }

  if (patterns.length === 0) return map;

  const positive = [];
  const negative = [];
  for (const raw of patterns) {
    const str = String(raw).trim();
    if (!str) continue;
    if (str.startsWith("!")) {
      const cleaned = str.slice(1).replace(/^\.\//, "");
      if (cleaned) negative.push(globToDirRegex(cleaned));
    } else {
      const cleaned = str.replace(/^\.\//, "");
      if (cleaned) positive.push(globToDirRegex(cleaned));
    }
  }
  if (positive.length === 0) return map;

  const dirs = new Set();
  const fileSet = new Set(files);
  for (const rel of files) {
    const parts = rel.split("/");
    if (parts.length < 2) continue;
    for (let k = 1; k < parts.length; k++) {
      const dir = parts.slice(0, k).join("/");
      if (dirs.has(dir)) continue;
      if (!fileSet.has(`${dir}/package.json`)) continue;
      if (positive.some((re) => re.test(dir)) && !negative.some((re) => re.test(dir))) {
        dirs.add(dir);
      }
    }
  }
  for (const dir of dirs) {
    const pkg = pkgJsonMap.get(dir);
    if (pkg && typeof pkg.name === "string" && pkg.name) {
      map.set(pkg.name, { dir, pkg });
    }
  }
  return map;
}

/** Collect candidate target strings from a Node exports/imports value in priority order. */
export function collectExportTargets(value, out = []) {
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, out);
    return out;
  }
  if (value && typeof value === "object") {
    const seen = new Set();
    for (const key of EXPORT_CONDITION_ORDER) {
      if (Object.hasOwn(value, key)) {
        seen.add(key);
        collectExportTargets(value[key], out);
      }
    }
    for (const key of Object.keys(value)) {
      if (!seen.has(key)) collectExportTargets(value[key], out);
    }
  }
  return out;
}

/**
 * Match a subpath (e.g. `"."`, `"./utils"`, `"#internal/a"`) against a
 * package.json `exports` or `imports` map. Returns `{ matched, targets }`.
 */
export function matchPackageMap(mapObj, key) {
  if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) {
    return { matched: false, targets: [] };
  }
  if (Object.hasOwn(mapObj, key)) {
    const val = mapObj[key];
    return { matched: true, targets: val === null ? [] : collectExportTargets(val) };
  }

  let best = null;
  for (const [pattern, val] of Object.entries(mapObj)) {
    const star = pattern.indexOf("*");
    if (star < 0) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    if (key.length < prefix.length + suffix.length) continue;
    if (
      !best ||
      prefix.length > best.prefix.length ||
      (prefix.length === best.prefix.length && suffix.length > best.suffix.length)
    ) {
      best = { prefix, suffix, val };
    }
  }
  if (!best) return { matched: false, targets: [] };
  if (best.val === null) return { matched: true, targets: [] };
  const capture = key.slice(best.prefix.length, key.length - best.suffix.length);
  const rawTargets = collectExportTargets(best.val);
  const expanded = rawTargets.map((t) => t.split("*").join(capture));
  return { matched: true, targets: expanded };
}
