// stale.mjs — is a doc older than the code it describes, by git history alone
// (and optionally uncommitted working-tree or branch changes since a base ref).
//
// For each tracked doc: find the commit that last touched it, then ask git for
// the commits after that one that touched the code the doc maps to (mapping.mjs).
// Any such commit makes the doc `stale`; none makes it `current`. When the doc
// maps to no code, or git cannot give a trustworthy history (not a repository, no
// commits, a shallow clone), the answer is `can't tell`: it is never `current` by
// default. By default only committed history counts; `workingTree: true` also
// flags uncommitted modified/untracked code files before committing, and `base`
// scopes committed drift to changes since that ref (`base...HEAD`).
//
// `exec` is injected (pi.exec in index.ts, a real git in tests) and every git
// command runs as an argument vector, never through a shell.

import { isDocPath, mapDoc } from "./mapping.mjs";

const TIMEOUT_MS = 20_000;
/** Pathspecs per `git log` call, so a README over a large tree stays one short command. */
const CHUNK = 200;
const SHOWN_CHANGES = 5;
const STALE = "stale";
const CURRENT = "current";
const UNKNOWN = "can't tell";
const REF = /^[A-Za-z0-9_][A-Za-z0-9_./@^~-]*$/;

/**
 * @typedef {{
 *   path: string,
 *   sha: string | null,
 *   date: string | null,
 *   workingTree?: boolean,
 *   untracked?: boolean,
 * }} Change
 * @typedef {{
 *   path: string,
 *   status: "stale" | "current" | "can't tell",
 *   reason: string,
 *   doc: { sha: string, date: string } | null,
 *   mapped: { path: string, via: string }[],
 *   changed: Change[],
 * }} DocReport
 */

const unknown = (path, reason) => ({
  path,
  status: UNKNOWN,
  reason,
  doc: null,
  mapped: [],
  changed: [],
});

const report = (docs, error) => {
  const summary = { [STALE]: 0, [CURRENT]: 0, [UNKNOWN]: 0 };
  for (const doc of docs) summary[doc.status]++;
  return error ? { docs, summary, error } : { docs, summary };
};

const splitZ = (stdout) =>
  String(stdout ?? "")
    .split("\0")
    .filter(Boolean);

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `[sha, date]` of the newest commit for each file a log lists, newest first. */
function parseLog(stdout) {
  const commits = [];
  for (const chunk of String(stdout).split("\x01").slice(1)) {
    const end = chunk.indexOf("\0");
    const [sha, date] = chunk.slice(0, end).split("\t");
    const names = chunk
      .slice(end + 1)
      .replace(/^\n/, "")
      .split("\0")
      .filter(Boolean);
    commits.push({ sha, date, names });
  }
  return commits;
}

/**
 * Judge every doc in the repository (or only those under `prefixes`).
 * @param {{
 *   exec: (cmd: string, args: string[], opts?: { timeout?: number }) =>
 *     Promise<{ code: number, stdout: string, stderr: string }>,
 *   root: string,
 *   readFile: (rel: string) => Promise<string | null>,
 *   prefixes?: string[],
 *   workingTree?: boolean,
 *   base?: string,
 * }} input
 */
export async function checkDocs({
  exec,
  root,
  readFile,
  prefixes = [],
  workingTree = false,
  base = undefined,
}) {
  const hasBase = base !== undefined && base !== "";
  if (hasBase && (typeof base !== "string" || !REF.test(base))) {
    return report([], `"${base}" is not a usable ref`);
  }

  const git = (...args) =>
    exec("git", ["-C", root, "--literal-pathspecs", ...args], { timeout: TIMEOUT_MS }).catch(
      (error) => ({ code: 1, stdout: "", stderr: String(error?.message ?? error) }),
    );

  const shallow = await git("rev-parse", "--is-shallow-repository");
  if (shallow.code !== 0) return report([unknown("(repository)", "not a git repository")]);

  const listed = await git("ls-files", "-z");
  const tracked = new Set(splitZ(listed.stdout));
  const paths = [...tracked]
    .filter(isDocPath)
    .filter(
      (path) =>
        prefixes.length === 0 ||
        prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)),
    )
    .sort();

  const head = await git("rev-parse", "--verify", "-q", "HEAD");
  let blocker = null;
  if (head.code !== 0) blocker = "no commits yet, so there is no history";
  else if (shallow.stdout.trim() === "true")
    blocker = "shallow clone: the history is incomplete (fetch it with `git fetch --unshallow`)";
  if (blocker) return report(paths.map((path) => unknown(path, blocker)));

  let baseSet = null;
  if (hasBase) {
    const resolved = await git("rev-parse", "--verify", "-q", `${base}^{commit}`);
    if (resolved.code !== 0) return report([], `unknown base ref: ${base}`);
    const diff = await git("diff", "--name-only", "-z", `${base}...HEAD`);
    if (diff.code !== 0) {
      return report([], `git diff against ${base} failed: ${diff.stderr.trim()}`);
    }
    baseSet = new Set(splitZ(diff.stdout));
  }

  const files = new Set(tracked);
  const untrackedSet = new Set();
  const workingTreeChanged = new Set();
  const dirtyDocs = new Set();
  if (workingTree) {
    const [dirty, untracked] = await Promise.all([
      git("diff", "--name-only", "-z", "HEAD"),
      git("ls-files", "--others", "--exclude-standard", "-z"),
    ]);
    if (dirty.code !== 0) {
      return report([], `git diff against HEAD failed: ${dirty.stderr.trim()}`);
    }
    if (untracked.code !== 0) {
      return report([], `git ls-files for untracked files failed: ${untracked.stderr.trim()}`);
    }
    for (const file of splitZ(dirty.stdout)) {
      files.add(file);
      workingTreeChanged.add(file);
      if (isDocPath(file)) dirtyDocs.add(file);
    }
    for (const file of splitZ(untracked.stdout)) {
      files.add(file);
      untrackedSet.add(file);
      workingTreeChanged.add(file);
    }
  }

  const untrackedText = new Map();
  const readUntracked = async (file) => {
    if (!untrackedText.has(file)) untrackedText.set(file, await readFile(file));
    return untrackedText.get(file);
  };

  const found = new Map();
  const find = async (name) => {
    if (!found.has(name)) {
      const result = await git("grep", "-l", "-z", "-w", "-F", "-e", name);
      const hits = result.code === 0 ? splitZ(result.stdout) : [];
      if (workingTree && untrackedSet.size > 0) {
        const pattern = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);
        for (const file of untrackedSet) {
          const content = await readUntracked(file);
          if (content && pattern.test(content)) hits.push(file);
        }
      }
      found.set(name, hits);
    }
    return found.get(name);
  };

  const docs = [];
  for (const path of paths) {
    docs.push(
      await judge({
        git,
        path,
        files,
        find,
        readFile,
        workingTree,
        dirtyDocs,
        workingTreeChanged,
        untrackedSet,
        base: hasBase ? base : undefined,
        baseSet,
      }),
    );
  }
  return report(docs);
}

function changeReason({ count, total, base, workingTree }) {
  const lead = count > 0 ? `${count} of ${total}` : `none of ${total}`;
  if (base) {
    return `${lead} mapped files changed since ${base}${workingTree ? " or in working tree" : ""}`;
  }
  if (workingTree) {
    return `${lead} mapped files changed after the doc's last commit or in working tree`;
  }
  return `${lead} mapped files changed after the doc's last commit`;
}

async function judge({
  git,
  path,
  files,
  find,
  readFile,
  workingTree,
  dirtyDocs,
  workingTreeChanged,
  untrackedSet,
  base,
  baseSet,
}) {
  const text = await readFile(path);
  if (text === null) return unknown(path, "could not read the doc");
  const mapping = await mapDoc({ doc: path, text, files, find });
  if (mapping.files.length === 0) {
    return unknown(path, "no code mapped: it names no tracked file, directory or identifier");
  }

  const last = await git("log", "-1", "--format=%H%x09%cI", "--", path);
  const [sha, date] = last.stdout.trim().split("\t");
  if (last.code !== 0 || !sha) return unknown(path, "no commit found for the doc");

  if (workingTree && dirtyDocs.has(path)) {
    return {
      path,
      status: CURRENT,
      reason: "doc has uncommitted working-tree edits",
      doc: { sha, date },
      mapped: mapping.files,
      changed: [],
    };
  }

  const covered = new Set(mapping.files.map((item) => item.path));
  const loose = mapping.files
    .map((item) => item.path)
    .filter((p) => !mapping.dirs.some((d) => p.startsWith(`${d}/`)));
  const specs = [...mapping.dirs, ...loose];
  const changed = new Map();
  for (let i = 0; i < specs.length; i += CHUNK) {
    const log = await git(
      "log",
      `${sha}..HEAD`,
      "--format=%x01%H%x09%cI",
      "--name-only",
      "-z",
      "--",
      ...specs.slice(i, i + CHUNK),
    );
    if (log.code !== 0) return unknown(path, "git log failed for the mapped code");
    for (const commit of parseLog(log.stdout)) {
      for (const name of commit.names) {
        if (covered.has(name) && (!baseSet || baseSet.has(name)) && !changed.has(name)) {
          changed.set(name, { path: name, sha: commit.sha, date: commit.date });
        }
      }
    }
  }

  if (workingTree) {
    for (const name of covered) {
      if (workingTreeChanged.has(name)) {
        changed.set(name, {
          path: name,
          sha: null,
          date: null,
          workingTree: true,
          untracked: untrackedSet.has(name),
        });
      }
    }
  }

  const list = [...changed.values()].sort((a, b) => {
    if (Boolean(a.workingTree) !== Boolean(b.workingTree)) return a.workingTree ? -1 : 1;
    if (a.date === b.date) return a.path < b.path ? -1 : 1;
    return a.date < b.date ? 1 : -1;
  });
  return {
    path,
    status: list.length > 0 ? STALE : CURRENT,
    reason: changeReason({ count: list.length, total: covered.size, base, workingTree }),
    doc: { sha, date },
    mapped: mapping.files,
    changed: list,
  };
}

const day = (iso) => String(iso).slice(0, 10);
const short = (sha) => String(sha).slice(0, 7);

function formatChange(item) {
  if (item.workingTree) {
    return `${item.path} (${item.untracked ? "untracked" : "working tree"})`;
  }
  return `${item.path} ${day(item.date)} (${short(item.sha)})`;
}

function line(doc) {
  if (!doc.doc) return `${doc.status}\t${doc.path}\t${doc.reason}`;
  const since = `doc last changed ${day(doc.doc.date)} (${short(doc.doc.sha)})`;
  if (doc.status === CURRENT) return `${doc.status}\t${doc.path}\t${since}; ${doc.reason}`;
  const shown = doc.changed.slice(0, SHOWN_CHANGES).map(formatChange);
  const more = doc.changed.length - shown.length;
  return `${doc.status}\t${doc.path}\t${since}; changed since: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
}

/** One tab-separated line per doc, status first, then a summary line. */
export function formatText({ docs, summary }) {
  if (docs.length === 0) return "docs-drift: no docs found";
  const total = `${docs.length} doc${docs.length === 1 ? "" : "s"}`;
  return [
    ...docs.map(line),
    `docs-drift: ${summary[STALE]} stale, ${summary[CURRENT]} current, ${summary[UNKNOWN]} can't tell (${total})`,
  ].join("\n");
}

export function formatJson(result) {
  return JSON.stringify(result, null, 2);
}
