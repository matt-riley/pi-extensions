# pi-agents: create or improve an `AGENTS.md`, and audit what pi loads

Two commands: `/agents` creates or improves an `AGENTS.md`; `/prose-audit` reports
which loaded instructions are dead, enforceable or worth keeping as prose.

`/agents [dir]` starts a repository-aware initialization task using the active
agent and its normal tools. With no argument it uses the session working directory.

```
/agents              # here
/agents packages/api # a named directory
```

The argument is one path, so spaces need no shell quoting. Relative paths resolve
against the session working directory. If the agent is busy, the task is queued
as a follow-up. This uses the current model and its usual provider costs and
permissions; dispatching the task does not mean the file has already been edited.

## What it writes

The agent inspects existing instructions, README/contributor docs, manifests,
lockfiles, CI, build/test configuration, and representative code. It creates or
improves the selected directory’s `AGENTS.md` with concise, project-specific
instructions, guided by the [AGENTS.md examples](https://agents.md/#examples):

- Development environment and setup tips, including the actual package manager.
- Useful build, test, lint and type-check commands with their working directory.
- Testing instructions, code conventions, and supported commit/PR guidance.
- Project overview, important structure and security gotchas where relevant.

Investigate these topics without imposing headings or inventing policies. This
also works with non-JavaScript projects.
The reference topics are included in the request, so fetching the site is not
required at runtime.

## Existing guidance

The request tells the agent to read the complete existing file and preserve useful
rules, commands, caveats and user edits. A Commands heading does not prevent
improvement. It should correct guidance only with repository evidence, avoid
duplicating inherited instructions, and leave an already useful file unchanged
when there is nothing useful to add. It must re-read before editing and review
the diff for lost guidance. Editorial quality and preservation depend on the
active model. The task can revise existing text, not just append to it.

Case-insensitive matching targets `AGENTS.MD` in place. A symlink is resolved and
the request names its target as the only editable file, keeping the link intact.
The extension itself does not write a scaffold or replace existing content.
Atomic-write behavior depends on the tools used by the agent.

## Scope and failures

Only the selected `AGENTS.md` (or its resolved symlink target) should change—not
project code, other context files or global configuration. Relevant ancestor and
nested instructions may be read for context, but are not rewritten. No commits,
deployments, dependency installations or policy changes are requested.

Missing/non-directory paths, unreadable instructions and broken symlinks are
reported before starting a task. An `AGENTS.override.md` is reported instead of
editing a file it shadows. Write failures are reported by the agent through its
normal tools. File edits and model judgment are not enforced by a separate
extension-specific sandbox.

## `/prose-audit`: report only

`/prose-audit` takes no arguments. It sorts every instruction in the files pi
loaded into the prompt into exactly one group and prints a report. It never edits,
writes or deletes a file, never calls a model, and never starts a task.

The file list comes from pi itself: `ctx.getSystemPromptOptions()` (pi 1.8.0 or
later) names the `contextFiles` (AGENTS.md or CLAUDE.md, including the user-level
one in `~/.pi/agent`, or `PI_CODING_AGENT_DIR` when set) and the `skills`. Paths
are never guessed. Files under the agent directory are labelled user-level, the rest
project. Only absolute `.md` paths whose names do not look like credentials are read.
System-prompt text with no file path (`SYSTEM.md`, `APPEND_SYSTEM.md`) is not scanned.

Each list item, and each sentence of other prose, is one instruction. Headings, code
blocks, tables, frontmatter and fragments under three words are skipped. Groups, first
match wins:

- **Dead:** the same instruction as an earlier one (any scanned file), a backticked
  relative path with a directory part (`docs/x.md`, `dir/`) that exists neither next to
  the file nor in the project root, or an `npm run <script>` missing from the project's
  `package.json`. User-level files are checked against their own directory only, and
  skip the `npm run` check.
- **Enforceable:** matches a mechanical rule a lint, formatter, hook, CI job or test
  could enforce: a banned construct, a style rule, a numeric limit, a commit format, a
  run-before-commit gate, a typing rule, or an "every X must have Y" invariant. The
  report names the check.
- **Keep as prose:** everything else.

The report lists each finding as `file:line` with a short reason and the instruction
text. Classification is heuristic: a relative path that is only meaningful inside
another package can show up as dead, so read the reason before acting.

It fails closed. If `getSystemPromptOptions` is missing or throws, or pi reports no
`contextFiles` or `skills` list, it prints the error and scans nothing. A file it cannot
read, or refuses to read, is listed in the report rather than skipped silently.
