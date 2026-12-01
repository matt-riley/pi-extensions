import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  createCheckpointStore,
  diffCheckpoint,
  formatCheckpointList,
  formatDiffSummary,
  formatUndoConfirmMessage,
  gitRepoRoot,
  isMutatingToolCall,
  parseCheckpointArgs,
  parseDiffTurnArgs,
  parseNameStatus,
  parseUndoArgs,
  restoreCheckpoint,
  snapshotWorkingTree,
} from "../checkpoint.mjs";
import piCheckpointExtension from "../index.ts";

function makeTempRepo(t, prefix = "checkpoint-test-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
    });
  git("init", "-q");
  git("config", "user.name", "Checkpoint Test");
  git("config", "user.email", "checkpoint@example.com");
  writeFileSync(path.join(dir, ".gitignore"), "ignored.log\nignored-dir/\n");
  writeFileSync(path.join(dir, "tracked.txt"), "initial\n");
  writeFileSync(path.join(dir, "remove-me.txt"), "keep at base\n");
  git("add", ".");
  git("commit", "-qm", "initial commit");
  return { dir, git };
}

function makeExtensionHarness(cwd, { hasUI = true, confirmResult = true } = {}) {
  const handlers = new Map();
  const commands = new Map();
  const notifications = [];
  const confirms = [];
  const pi = {
    on(event, handler) {
      handlers.set(event, handler);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
  };
  piCheckpointExtension(pi);
  const ctx = {
    cwd,
    hasUI,
    ui: {
      notify(text, level) {
        notifications.push({ text, level });
      },
      async confirm(title, message) {
        confirms.push({ title, message });
        return typeof confirmResult === "function" ? confirmResult(title, message) : confirmResult;
      },
    },
  };
  return { handlers, commands, notifications, confirms, ctx };
}

// ---------------------------------------------------------------------------
// Store & parser unit tests

test("createCheckpointStore maintains bounded stack and supports lookup/clear", () => {
  const store = createCheckpointStore({ max: 3 });
  assert.equal(store.size, 0);
  assert.equal(store.latest(), null);
  assert.equal(store.get(), null);

  const c1 = store.push({ label: "one", tree: "1111111", cwd: "/repo", createdAt: "t1" });
  const c2 = store.push({ label: "two", tree: "2222222", cwd: "/repo", createdAt: "t2" });
  const c3 = store.push({ label: "three", tree: "3333333", cwd: "/repo", createdAt: "t3" });
  const c4 = store.push({ label: "four", tree: "4444444", cwd: "/repo", createdAt: "t4" });

  assert.equal(c1.id, "cp-1");
  assert.equal(c4.id, "cp-4");
  assert.equal(store.size, 3);
  assert.deepEqual(
    store.list().map((c) => c.id),
    ["cp-2", "cp-3", "cp-4"],
  );
  assert.equal(store.latest(), c4);
  assert.equal(store.get(), c4);
  assert.equal(store.get("cp-2"), c2);
  assert.equal(store.get("3"), c3);
  assert.equal(store.get("cp-1"), null);

  assert.equal(store.clear(), 3);
  assert.equal(store.size, 0);
  const c5 = store.push({ label: "fresh", tree: "5555555", cwd: "/repo" });
  assert.equal(c5.id, "cp-1");
});

test("isMutatingToolCall classifies edit, write, read-only bash, and mutating bash", () => {
  assert.equal(isMutatingToolCall("edit", { path: "a.txt" }), true);
  assert.equal(isMutatingToolCall("write", { path: "a.txt" }), true);
  assert.equal(isMutatingToolCall("read", { path: "a.txt" }), false);
  assert.equal(isMutatingToolCall("grep", { pattern: "foo" }), false);

  assert.equal(isMutatingToolCall("bash", { command: "ls -la" }), false);
  assert.equal(isMutatingToolCall("bash", { command: "git status" }), false);
  assert.equal(isMutatingToolCall("bash", { command: "rtk git diff" }), false);
  assert.equal(isMutatingToolCall("bash", { command: "" }), false);

  assert.equal(isMutatingToolCall("bash", { command: "rm -rf dist" }), true);
  assert.equal(isMutatingToolCall("bash", { command: "echo hi > out.txt" }), true);
  assert.equal(isMutatingToolCall("bash", { command: "npm test" }), true);
  assert.equal(isMutatingToolCall("bash", { command: "rtk git commit -m x" }), true);
});

test("command argument parsers and formatters handle common inputs", () => {
  assert.deepEqual(parseCheckpointArgs(""), { action: "save", label: "manual" });
  assert.deepEqual(parseCheckpointArgs("  before refactor  "), {
    action: "save",
    label: "before refactor",
  });
  assert.deepEqual(parseCheckpointArgs("list"), { action: "list" });
  assert.deepEqual(parseCheckpointArgs("clear"), { action: "clear" });

  assert.deepEqual(parseUndoArgs(""), { force: false, id: undefined });
  assert.deepEqual(parseUndoArgs("--force"), { force: true, id: undefined });
  assert.deepEqual(parseUndoArgs("cp-2 --force"), { force: true, id: "cp-2" });
  assert.deepEqual(parseUndoArgs("-f 3"), { force: true, id: "3" });

  assert.deepEqual(parseDiffTurnArgs(""), { id: undefined });
  assert.deepEqual(parseDiffTurnArgs(" cp-4 "), { id: "cp-4" });

  assert.deepEqual(parseNameStatus("M\0a.txt\0A\0dir/with space.txt\0D\0old.txt\0"), [
    { status: "M", path: "a.txt" },
    { status: "A", path: "dir/with space.txt" },
    { status: "D", path: "old.txt" },
  ]);

  assert.equal(formatCheckpointList([]), "No checkpoints saved.");
  const listText = formatCheckpointList([
    { id: "cp-1", tree: "abcdef1234567890", label: "first", createdAt: "2026-01-01T00:00:00Z" },
    { id: "cp-2", tree: "1234567890abcdef", label: "second", createdAt: "2026-01-01T00:01:00Z" },
  ]);
  assert.match(listText, /Checkpoints \(2\):/);
  assert.ok(listText.indexOf("cp-2") < listText.indexOf("cp-1"));

  const cp = { id: "cp-1", tree: "abcdef1234567890", label: "auto: edit" };
  assert.match(
    formatDiffSummary(cp, { changed: false, files: [], shortstat: "" }),
    /No changes since checkpoint\./,
  );
  const diffText = formatDiffSummary(cp, {
    changed: true,
    files: [
      { status: "M", path: "a.txt" },
      { status: "A", path: "b.txt" },
    ],
    shortstat: "2 files changed, 3 insertions(+)",
  });
  assert.match(diffText, /M a\.txt/);
  assert.match(diffText, /A b\.txt/);
  assert.match(diffText, /2 files changed/);

  const confirmMsg = formatUndoConfirmMessage(cp, {
    changed: true,
    files: [{ status: "M", path: "a.txt" }],
    shortstat: "1 file changed",
  });
  assert.match(confirmMsg, /1 file will be reverted/);
  assert.match(confirmMsg, /M a\.txt/);
});

// ---------------------------------------------------------------------------
// Real git repository tests

test("snapshotWorkingTree returns null outside a git repo", async (t) => {
  const nonGit = mkdtempSync(path.join(tmpdir(), "checkpoint-nongit-"));
  t.after(() => rmSync(nonGit, { recursive: true, force: true }));
  assert.equal(await gitRepoRoot(nonGit), null);
  assert.equal(await snapshotWorkingTree(nonGit), null);
});

test("snapshotWorkingTree captures tracked + untracked non-ignored files without touching real index or stash", async (t) => {
  const { dir, git } = makeTempRepo(t);
  writeFileSync(path.join(dir, "tracked.txt"), "staged-content\n");
  git("add", "tracked.txt");
  writeFileSync(path.join(dir, "tracked.txt"), "working-content\n");
  writeFileSync(path.join(dir, "untracked.txt"), "new untracked\n");
  writeFileSync(path.join(dir, "ignored.log"), "secret ignored\n");

  const indexBefore = readFileSync(path.join(dir, ".git", "index"));
  const sub = path.join(dir, "nested");
  mkdirSync(sub);

  const snap = await snapshotWorkingTree(sub);
  assert.ok(snap);
  assert.match(snap.tree, /^[0-9a-f]{40}$/);
  assert.equal(git("cat-file", "-t", snap.tree).trim(), "tree");

  // Real index and stash are untouched.
  const indexAfter = readFileSync(path.join(dir, ".git", "index"));
  assert.deepEqual(indexAfter, indexBefore);
  assert.equal(git("stash", "list").trim(), "");

  // Tree includes untracked.txt and working-content of tracked.txt, excludes ignored.log.
  const entries = git("ls-tree", "--name-only", snap.tree).trim().split("\n");
  assert.ok(entries.includes("tracked.txt"));
  assert.ok(entries.includes("untracked.txt"));
  assert.ok(!entries.includes("ignored.log"));
  assert.equal(git("show", `${snap.tree}:tracked.txt`), "working-content\n");
});

test("diffCheckpoint and restoreCheckpoint handle tracked, untracked, deleted, ignored, and path/dir swaps", async (t) => {
  const { dir, git } = makeTempRepo(t);
  writeFileSync(path.join(dir, "untracked-base.txt"), "base untracked\n");
  writeFileSync(path.join(dir, "swap"), "was a file\n");
  writeFileSync(path.join(dir, "ignored.log"), "ignore v1\n");

  const snap = await snapshotWorkingTree(dir);
  assert.ok(snap);

  // Immediately after snapshot: no diff.
  const cleanDiff = await diffCheckpoint(dir, snap.tree);
  assert.equal(cleanDiff?.changed, false);
  assert.deepEqual(cleanDiff?.files, []);

  // Mutate working tree in every way + stage something in real index to verify index stays untouched.
  writeFileSync(path.join(dir, "tracked.txt"), "mutated tracked\n");
  rmSync(path.join(dir, "remove-me.txt"));
  writeFileSync(path.join(dir, "untracked-base.txt"), "mutated untracked\n");
  mkdirSync(path.join(dir, "added-dir", "deep"), { recursive: true });
  writeFileSync(path.join(dir, "added-dir", "deep", "new.txt"), "added after checkpoint\n");
  rmSync(path.join(dir, "swap"));
  mkdirSync(path.join(dir, "swap"));
  writeFileSync(path.join(dir, "swap", "child.txt"), "replaced file with dir\n");
  writeFileSync(path.join(dir, "ignored.log"), "ignore v2\n");
  mkdirSync(path.join(dir, "ignored-dir"));
  writeFileSync(path.join(dir, "ignored-dir", "keep.txt"), "keep ignored dir\n");

  const indexBefore = readFileSync(path.join(dir, ".git", "index"));

  const diff = await diffCheckpoint(dir, snap.tree);
  assert.equal(diff?.changed, true);
  const byPath = new Map(diff.files.map((f) => [f.path, f.status]));
  assert.equal(byPath.get("tracked.txt"), "M");
  assert.equal(byPath.get("remove-me.txt"), "D");
  assert.equal(byPath.get("untracked-base.txt"), "M");
  assert.equal(byPath.get("added-dir/deep/new.txt"), "A");
  assert.equal(byPath.get("swap"), "D");
  assert.equal(byPath.get("swap/child.txt"), "A");
  assert.equal(byPath.has("ignored.log"), false);
  assert.equal(byPath.has("ignored-dir/keep.txt"), false);
  assert.ok(diff.shortstat.length > 0);

  // Restore to checkpoint.
  const restored = await restoreCheckpoint(dir, snap.tree);
  assert.equal(restored.restored, true);
  assert.equal(restored.changed, true);

  assert.equal(readFileSync(path.join(dir, "tracked.txt"), "utf8"), "initial\n");
  assert.equal(readFileSync(path.join(dir, "remove-me.txt"), "utf8"), "keep at base\n");
  assert.equal(readFileSync(path.join(dir, "untracked-base.txt"), "utf8"), "base untracked\n");
  assert.equal(readFileSync(path.join(dir, "swap"), "utf8"), "was a file\n");
  assert.equal(existsSync(path.join(dir, "added-dir", "deep", "new.txt")), false);
  assert.equal(existsSync(path.join(dir, "added-dir")), false);

  // Ignored files and real git index were preserved.
  assert.equal(readFileSync(path.join(dir, "ignored.log"), "utf8"), "ignore v2\n");
  assert.equal(
    readFileSync(path.join(dir, "ignored-dir", "keep.txt"), "utf8"),
    "keep ignored dir\n",
  );
  assert.deepEqual(readFileSync(path.join(dir, ".git", "index")), indexBefore);
  assert.equal(git("stash", "list").trim(), "");

  // Second restore is a no-op.
  const second = await restoreCheckpoint(dir, snap.tree);
  assert.equal(second.restored, true);
  assert.equal(second.changed, false);
});

// ---------------------------------------------------------------------------
// Extension wiring tests

test("extension auto-snapshots once per user input before first mutating tool call and resets on session_start", async (t) => {
  const { dir } = makeTempRepo(t);
  const { handlers, commands, notifications, ctx } = makeExtensionHarness(dir);

  // Read-only calls do not trigger a snapshot.
  await handlers.get("input")({}, ctx);
  await handlers.get("tool_call")({ toolName: "read", input: { path: "tracked.txt" } }, ctx);
  await handlers.get("tool_call")({ toolName: "bash", input: { command: "git status" } }, ctx);

  await commands.get("checkpoint").handler("list", ctx);
  assert.equal(notifications.at(-1).text, "No checkpoints saved.");

  // Two concurrent mutating tool calls in the same turn produce exactly one snapshot.
  await Promise.all([
    handlers.get("tool_call")({ toolName: "edit", input: { path: "tracked.txt" } }, ctx),
    handlers.get("tool_call")({ toolName: "write", input: { path: "other.txt" } }, ctx),
  ]);
  await commands.get("checkpoint").handler("list", ctx);
  assert.match(notifications.at(-1).text, /^Checkpoints \(1\):/);

  // Another mutating call in the same turn does not add another snapshot.
  await handlers.get("tool_call")({ toolName: "bash", input: { command: "touch extra.txt" } }, ctx);
  await commands.get("checkpoint").handler("list", ctx);
  assert.match(notifications.at(-1).text, /^Checkpoints \(1\):/);

  // A new user input re-arms auto-snapshot.
  await handlers.get("input")({}, ctx);
  await handlers.get("tool_call")({ toolName: "bash", input: { command: "touch extra.txt" } }, ctx);
  await commands.get("checkpoint").handler("list", ctx);
  assert.match(notifications.at(-1).text, /^Checkpoints \(2\):/);

  // session_start clears the stack.
  await handlers.get("session_start")({}, ctx);
  await commands.get("checkpoint").handler("list", ctx);
  assert.equal(notifications.at(-1).text, "No checkpoints saved.");
});

test("extension /checkpoint, /diff-turn, and /undo commands work with confirmation and --force", async (t) => {
  const { dir } = makeTempRepo(t);
  let allowConfirm = false;
  const { commands, notifications, confirms, ctx } = makeExtensionHarness(dir, {
    hasUI: true,
    confirmResult: () => allowConfirm,
  });

  // Manual save.
  await commands.get("checkpoint").handler("before change", ctx);
  assert.match(notifications.at(-1).text, /Saved checkpoint cp-1 .* — before change/);

  // Modify a file and inspect /diff-turn.
  writeFileSync(path.join(dir, "tracked.txt"), "changed during turn\n");
  await commands.get("diff-turn").handler("", ctx);
  assert.match(notifications.at(-1).text, /M tracked\.txt/);

  // /undo asks for confirmation; declining leaves the file changed.
  await commands.get("undo").handler("", ctx);
  assert.equal(confirms.length, 1);
  assert.match(confirms[0].message, /1 file will be reverted/);
  assert.equal(notifications.at(-1).text, "Undo cancelled.");
  assert.equal(readFileSync(path.join(dir, "tracked.txt"), "utf8"), "changed during turn\n");

  // Confirming restores the file.
  allowConfirm = true;
  await commands.get("undo").handler("", ctx);
  assert.equal(confirms.length, 2);
  assert.match(notifications.at(-1).text, /Restored cp-1 \(before change\): 1 file reverted\./);
  assert.equal(readFileSync(path.join(dir, "tracked.txt"), "utf8"), "initial\n");

  // --force skips confirmation even without UI.
  writeFileSync(path.join(dir, "tracked.txt"), "changed again\n");
  const headlessCtx = { ...ctx, hasUI: false };
  await commands.get("undo").handler("", headlessCtx);
  assert.match(notifications.at(-1).text, /Pass --force/);
  assert.equal(readFileSync(path.join(dir, "tracked.txt"), "utf8"), "changed again\n");

  await commands.get("undo").handler("--force cp-1", headlessCtx);
  assert.equal(confirms.length, 2);
  assert.equal(readFileSync(path.join(dir, "tracked.txt"), "utf8"), "initial\n");

  // /checkpoint clear empties stack.
  await commands.get("checkpoint").handler("clear", ctx);
  assert.equal(notifications.at(-1).text, "Cleared 1 checkpoint(s).");
});
