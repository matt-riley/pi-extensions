// checkpoint.mjs — lightweight git-tree working-tree checkpoints.
//
// Snapshots the working tree (tracked + untracked non-ignored files) into a
// loose git tree object via a temporary GIT_INDEX_FILE, without ever touching
// the real .git/index or git stash.

import { execFile } from "node:child_process";
import { rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { blockedBashCommand } from "../../shared/bash-policy.mjs";
import { shortSha, workingTree } from "../../shared/revision.mjs";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_SUMMARY_FILES = 12;

export const MAX_CHECKPOINTS = 15;

const MUTATING_TOOLS = new Set(["edit", "write"]);

function runGit(cwd, args, { env = process.env, input } = {}) {
  if (input === undefined) {
    return run("git", args, {
      cwd,
      env,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    }).then((result) => String(result.stdout ?? ""));
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr ?? "").trim();
          reject(new Error(detail || error.message));
          return;
        }
        resolve(String(stdout ?? ""));
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

/** Resolve the git repository top-level directory for `cwd`, or null outside a work tree. */
export async function gitRepoRoot(cwd) {
  try {
    const inside = (await runGit(cwd, ["rev-parse", "--is-inside-work-tree"])).trim();
    if (inside !== "true") return null;
    const top = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).trim();
    return top || null;
  } catch {
    return null;
  }
}

/**
 * Snapshot the working tree (tracked + untracked non-ignored files) into a git
 * tree object using a throwaway index. Returns `{ tree, cwd }` or null outside git.
 */
export async function snapshotWorkingTree(cwd) {
  const root = await gitRepoRoot(cwd);
  if (!root) return null;
  const tree = await workingTree(root);
  if (!tree) return null;
  return { tree, cwd: root };
}

/** Parse `git diff --name-status --no-renames -z` output into `{ status, path }[]`. */
export function parseNameStatus(raw) {
  if (!raw) return [];
  const parts = raw.split("\0");
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const filePath = parts[i + 1];
    if (!status || !filePath) continue;
    files.push({ status, path: filePath });
  }
  return files;
}

/**
 * Diff a saved checkpoint `tree` against the current working tree without
 * touching the real git index. Returns null if the repo or tree is unavailable.
 */
export async function diffCheckpoint(cwd, tree) {
  const root = await gitRepoRoot(cwd);
  if (!root || !tree) return null;
  try {
    const type = (await runGit(root, ["cat-file", "-t", tree])).trim();
    if (type !== "tree") return null;
    const currentTree = await workingTree(root);
    if (!currentTree) return null;
    if (currentTree === tree) {
      return {
        changed: false,
        files: [],
        stat: "",
        shortstat: "",
      };
    }
    const [rawNames, stat, shortstat] = await Promise.all([
      runGit(root, [
        "diff",
        "--name-status",
        "--no-renames",
        "--no-color",
        "--no-ext-diff",
        "-z",
        tree,
        currentTree,
      ]),
      runGit(root, ["diff", "--stat", "--no-color", "--no-ext-diff", tree, currentTree]),
      runGit(root, ["diff", "--shortstat", "--no-color", "--no-ext-diff", tree, currentTree]),
    ]);
    const files = parseNameStatus(rawNames);
    return {
      changed: files.length > 0,
      files,
      stat: stat.trimEnd(),
      shortstat: shortstat.trim(),
    };
  } catch {
    return null;
  }
}

/** Remove empty parent directories from `dir` up to (but never including) `root`. */
async function pruneEmptyParents(root, dir) {
  const resolvedRoot = path.resolve(root);
  let current = path.resolve(dir);
  while (current !== resolvedRoot && current.startsWith(`${resolvedRoot}${path.sep}`)) {
    try {
      await rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

/**
 * Restore the working tree to `tree`: removes untracked non-ignored files added
 * after `tree`, and checks out modified/deleted files from `tree` using a
 * throwaway GIT_INDEX_FILE so the real .git/index and HEAD are untouched.
 */
export async function restoreCheckpoint(cwd, tree) {
  const root = await gitRepoRoot(cwd);
  if (!root) {
    return { restored: false, changed: false, files: [], error: "Not inside a git repository." };
  }
  const tmpIndex = path.join(
    tmpdir(),
    `pi-checkpoint-restore-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    const type = (await runGit(root, ["cat-file", "-t", tree])).trim();
    if (type !== "tree") {
      return { restored: false, changed: false, files: [], error: "Invalid checkpoint tree." };
    }
    const currentTree = await workingTree(root);
    if (!currentTree) {
      return {
        restored: false,
        changed: false,
        files: [],
        error: "Could not read current working tree.",
      };
    }
    if (currentTree === tree) {
      return { restored: true, changed: false, files: [] };
    }

    const rawNames = await runGit(root, [
      "diff",
      "--name-status",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "-z",
      tree,
      currentTree,
    ]);
    const files = parseNameStatus(rawNames);
    const added = files.filter((entry) => entry.status === "A");
    const toCheckout = files.filter((entry) => entry.status !== "A");

    // Delete added files first so path/directory replacements do not collide on checkout.
    const resolvedRoot = path.resolve(root);
    for (const entry of added) {
      const target = path.resolve(resolvedRoot, entry.path);
      if (!target.startsWith(`${resolvedRoot}${path.sep}`)) continue;
      await rm(target, { force: true });
      await pruneEmptyParents(resolvedRoot, path.dirname(target));
    }

    if (toCheckout.length > 0) {
      const scratchEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
      await runGit(root, ["read-tree", tree], { env: scratchEnv });
      const stdin = `${toCheckout.map((entry) => entry.path).join("\0")}\0`;
      await runGit(root, ["checkout-index", "-f", "-z", "--stdin"], {
        env: scratchEnv,
        input: stdin,
      });
    }

    return { restored: true, changed: true, files };
  } catch (error) {
    return {
      restored: false,
      changed: false,
      files: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(tmpIndex, { force: true });
  }
}

/** Bounded in-memory stack of `{ id, label, tree, createdAt, cwd }` checkpoints. */
export function createCheckpointStore({ max = MAX_CHECKPOINTS } = {}) {
  const limit = Math.max(1, Number.isFinite(max) ? Math.floor(max) : MAX_CHECKPOINTS);
  let seq = 0;
  let items = [];

  return {
    get size() {
      return items.length;
    },
    push({ label, tree, cwd, createdAt = new Date().toISOString() }) {
      const entry = {
        id: `cp-${++seq}`,
        label: String(label ?? "manual").trim() || "manual",
        tree,
        createdAt,
        cwd,
      };
      items.push(entry);
      if (items.length > limit) {
        items = items.slice(items.length - limit);
      }
      return entry;
    },
    list() {
      return [...items];
    },
    latest() {
      return items.length > 0 ? items[items.length - 1] : null;
    },
    get(id) {
      const key = String(id ?? "").trim();
      if (!key) return items.length > 0 ? items[items.length - 1] : null;
      const normalized = /^\d+$/.test(key) ? `cp-${key}` : key;
      return items.find((item) => item.id === normalized) ?? null;
    },
    clear() {
      const count = items.length;
      items = [];
      seq = 0;
      return count;
    },
  };
}

/**
 * True when a tool call may mutate the working tree: `edit`, `write`, or a
 * `bash` command that is not classified as read-only by `shared/bash-policy.mjs`.
 */
export function isMutatingToolCall(toolName, input) {
  if (MUTATING_TOOLS.has(toolName)) return true;
  if (toolName !== "bash") return false;
  const command = typeof input?.command === "string" ? input.command.trim() : "";
  if (!command) return false;
  return Boolean(blockedBashCommand(command.replace(/^rtk\s+/, "")));
}

/** Parse `/checkpoint [list|clear|<label>]`. */
export function parseCheckpointArgs(args) {
  const trimmed = String(args ?? "").trim();
  if (trimmed === "list") return { action: "list" };
  if (trimmed === "clear") return { action: "clear" };
  return { action: "save", label: trimmed || "manual" };
}

/** Parse `/undo [--force] [id]`. */
export function parseUndoArgs(args) {
  const tokens = String(args ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  let force = false;
  let id;
  for (const token of tokens) {
    if (token === "--force" || token === "-f") {
      force = true;
    } else if (!id) {
      id = token;
    }
  }
  return { force, id };
}

/** Parse `/diff-turn [id]`. */
export function parseDiffTurnArgs(args) {
  const trimmed = String(args ?? "").trim();
  return { id: trimmed || undefined };
}

/** Format the checkpoint stack (newest first) for `/checkpoint list`. */
export function formatCheckpointList(entries) {
  if (!entries.length) return "No checkpoints saved.";
  const lines = entries
    .toReversed()
    .map(
      (entry) => `${entry.id}  ${shortSha(entry.tree, 7)}  ${entry.label}  (${entry.createdAt})`,
    );
  return `Checkpoints (${entries.length}):\n${lines.join("\n")}`;
}

/** Concise changed-file list used by `/diff-turn` and `/undo` confirmation. */
export function formatChangedFiles(files, maxListed = MAX_SUMMARY_FILES) {
  const shown = files.slice(0, maxListed).map((entry) => `  ${entry.status} ${entry.path}`);
  const remaining = files.length - shown.length;
  if (remaining > 0) shown.push(`  … and ${remaining} more`);
  return shown.join("\n");
}

/** Format `/diff-turn` output for a checkpoint and its diff result. */
export function formatDiffSummary(checkpoint, diff) {
  const header = `Diff since ${checkpoint.id} (${shortSha(checkpoint.tree, 7)} — ${checkpoint.label}):`;
  if (!diff.changed) {
    return `${header}\nNo changes since checkpoint.`;
  }
  const parts = [header, formatChangedFiles(diff.files)];
  if (diff.shortstat) parts.push(diff.shortstat);
  return parts.join("\n");
}

/** Format the confirmation body for `/undo` in TUI mode. */
export function formatUndoConfirmMessage(checkpoint, diff) {
  const count = diff.files.length;
  const noun = count === 1 ? "file" : "files";
  const lines = [
    `Restore working tree to ${checkpoint.id} (${shortSha(checkpoint.tree, 7)} — ${checkpoint.label})?`,
    `${count} ${noun} will be reverted:`,
    formatChangedFiles(diff.files),
  ];
  if (diff.shortstat) lines.push(diff.shortstat);
  return lines.join("\n");
}
