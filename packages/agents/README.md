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

## `/design-principles`, `/project-goals`, and `/empirical-research`

Three project-owned commands for durable judgement and measurable goals. They load
`.pi/principles.md` and `.pi/goals.json` **only when a command runs** and **only in
trusted projects** (`ctx.isProjectTrusted()`). Nothing is injected into ordinary
sessions, and the commands never create or edit either file.

### `.pi/principles.md`

Prose list items, one principle per bullet, each starting with a stable id (`P1`, `P2`, …):

```markdown
- **P1** [hard invariant]: Zero runtime dependencies (instead of npm runtime packages; enforced by scripts/check-conventions.mjs)
- P2: Keep nontrivial logic in plain .mjs modules instead of index.ts
```

Tag a principle with `[hard invariant]` (case-insensitive) to mark it as a hard
invariant. Any conflict with a hard invariant forces `/empirical-research` to return
`dont-proceed`. Optional `instead of ...` and `enforced by ...` / `check: ...` clauses
are parsed for reporting. Unknown format, missing ids, duplicate ids, empty statements,
or unreadable files are reported as validation errors.

### `.pi/goals.json`

Structured measurable goals validated against
`https://pi-extensions.mattriley.tools/schemas/goals.schema.json`:

```json
{
  "$schema": "https://pi-extensions.mattriley.tools/schemas/goals.schema.json",
  "version": 1,
  "goals": [
    {
      "id": "G1",
      "subsystem": "check",
      "goal": "npm run check stays fast",
      "priority": 1,
      "measure": { "command": "node bench/check.mjs", "direction": "lower", "bar": 60, "unit": "s" },
      "verification": "npm run check"
    }
  ]
}
```

- `/design-principles`: shows `.pi/principles.md` with its validation result.
- `/project-goals`: shows `.pi/goals.json` (sorted by priority) with its validation result.
- `/project-goals measure`: runs each goal's `measure.command` once using the shared
  counter contract (`{ completed > 0, cached: 0, value }` from `shared/measure.mjs`) and
  reports each goal against its bar, or `can't tell`.
- `/empirical-research <ask> | stop`: validates both files, creates a throwaway git worktree in code (when `agents.allowExperiments` is enabled), checks the ask against every
  principle and goal by id, runs the cheapest falsifying experiment (respecting
  `agents` settings in `pi-extensions.json`), and computes the verdict in code
  (`proceed`, `dont-proceed`, or `cant-tell`, failing closed). Background-job evidence
  counts only when the job completed untouched on the current revision. The run
  lifecycle is modelled as a pure state machine (`research-lifecycle.mjs`) and checked
  in `specs/empirical-research-lifecycle/` so interrupted experiments clean up their
  throwaway worktree.

### Settings (`pi-extensions.json`)

Configure options under the `agents` key in user or trusted project `pi-extensions.json`:

- `agents.allowExperiments` (boolean, default `true`): allow `/empirical-research` to run throwaway experiments.
- `agents.sampleRuns` (integer `2..20`, default `3`): uncached measurement samples per goal comparison.
- `agents.commandTimeoutMs` (integer `1000..600000`, default `60000`): timeout for measurement and gate commands.
- `agents.worktreeSetup` (string or `null`, default `null`): optional shell command run inside a newly created throwaway worktree before an experiment (for example, linking or installing dependencies); fails closed if it exits non-zero.

### Drafting proposals, subagent context, trail recording, and principles audit

- `/design-principles draft` and `/project-goals draft`: mine available sources
  (recorded corrections, `.pi/runs/decisions.tsv`, `AGENTS.md`) in trusted projects and
  write a proposal only to `.pi/runs/principles-draft.md` or `.pi/runs/goals-draft.json`.
  The commands never create or edit `.pi/principles.md` or `.pi/goals.json`.
- **Subagent child briefs:** while `/empirical-research` is active, a `tool_call` hook
  appends only the relevant principle and goal ids and text in a `## Context` block on
  `subagent` briefs (`child-brief.mjs`). Children receive nothing otherwise.
- **Decision trail:** when `trail` (`decision_log`) is loaded, `empirical_research_record`
  checks evidence and appends the verdict row to `.pi/runs/decisions.tsv` via
  `shared/trail.mjs`.
- `/prose-audit principles`: runs the read-only `/prose-audit` classifier over
  `.pi/principles.md` (trusted projects only) to flag principles a lint, test, or CI
  check could enforce instead of prose.

### Blinded eval (`/empirical-research --eval`) and opt-in `/plan` setting

- `/empirical-research --eval build [--source <file>]`: reads user-supplied cases from
  `.pi/eval-cases-source.json` (or `--source <file>`) and freezes them to
  `.pi/runs/eval-cases.json` with a SHA-256 hash. Refuses to overwrite already-frozen
  cases (no reruns to improve the result).
- `/empirical-research --eval grade <transcripts.json>`: verifies the frozen hash,
  rejects missing/duplicate/invalid runs, refuses regrading the same frozen set with new
  transcripts, reports agreement per case, and flags principles that were never used or
  never changed an answer. There is no automatic autonomy switch.
- `/empirical-research --eval --live --confirm`: opt-in only, requires explicit
  `--confirm`, records that an attempt started before the first run, replays each case
  twice in empty isolated temp directories (`--no-context-files --no-approve --no-tools`),
  fails closed on timeouts, non-zero exits, unknown cost, or unparseable output, and
  enforces the caps in `pi-extensions.json` (`agents.evalMaxRuns`,
  `agents.evalTimeoutSeconds`, `agents.evalMaxTurns`, `agents.evalMaxCostUsd`).
- **Opt-in `/plan` integration:** set `"planMode": { "includePrinciplesAndGoals": true }`
  in trusted project `.pi/pi-extensions.json` (default `false`) to include validated
  `.pi/principles.md` and `.pi/goals.json` in `/plan` prompts.
