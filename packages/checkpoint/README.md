# pi-checkpoint: lightweight git-tree turn checkpoints

Snapshot the working tree before the agent's first mutating tool call in a turn,
inspect what changed with `/diff-turn`, and revert cleanly with `/undo`.

There is nothing to configure after you [install the collection](../../README.md#install).

## How it works

1. On each new user input, the extension arms a one-shot auto-snapshot.
2. Right before the first mutating tool call in that turn (`edit`, `write`, or a
   non-read-only `bash` command classified by `shared/bash-policy.mjs`), it
   snapshots the working tree (tracked, staged, and untracked non-ignored files)
   into a loose git tree object using a temporary `GIT_INDEX_FILE`.
3. Your real `.git/index`, `HEAD`, and `git stash` are never touched. Ignored
   files (such as `node_modules/` or `.env`) are never included or removed.
4. Up to 15 checkpoints are kept in memory for the session and cleared on
   `session_start`.

## Commands

- `/checkpoint [list|clear|<label>]` — save a manual checkpoint (optional
  label), list saved checkpoints, or clear the stack.
- `/diff-turn [id]` — show a concise diff summary between the latest checkpoint
  (or the given id, e.g. `cp-2` or `2`) and the current working tree.
- `/undo [--force] [id]` — restore the working tree to the latest checkpoint (or
  the given id). In TUI mode, asks for confirmation with the changed file count
  and summary unless `--force` is passed.

## Limits

- Git repositories only (with at least one commit). Outside a git work tree,
  auto-snapshots stay silent and `/checkpoint` reports the reason.
- Restoring reverts working-tree files and deletes untracked non-ignored files
  added after the checkpoint; gitignored files and the real `.git/index` are
  left untouched.
- Checkpoints live in memory for the current session; loose tree objects are
  eventually collected by normal `git gc`.
