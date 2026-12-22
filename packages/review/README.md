# pi-review: semantic review of a change

Get a second look at a change: check it against the repository's preferences,
find callers it might affect, and filter review findings that the diff does not
support.

There are seven on-demand tools and five commands. `lint_change` and
`verify_findings` use TypeSafe judgments; `blast_radius` and `change_health`
search locally without a model call; `rerun_findings` reruns an adversary's
repro commands. `compare_designs` saves a comparison for `/view-design`. Pi offers `present_response` directly to the model. Tool search loads the six review and comparison tools on demand. `/rules add` checks a new rule against built-in and
user rules before writing `.agents/rules/<name>.md`; `/preflight` runs the
same read-only checklist as `change_health`.

## `/rules add`

Adds a judgement rule file after Jev compares the proposal to every existing
rule (built-ins and `.agents/rules/*.md`) in one request. Each comparison is a
choice among `distinct`, `covered`, `clarification`, and `conflict`. The command
shows any rule that is covered, clarifying, or in conflict, then asks for
approval before writing. It never overwrites an existing file; rejections,
unusable answers, covered/conflict overlap, and errors leave the tree unchanged.

With no flags, the TUI prompts for `name`, `subject`, `requirement`, `purpose`,
optional `applicability`, and an optional body. Non-interactive form:

```text
/rules add --name no-console-log --subject "…" --requirement "…" --purpose "…"
```

Add `--scaffold <typescript|go-ruleguard|go-analysis>` to also write a native
lint-rule scaffold once the rule is saved, into `.pi/lint-rules/<name>/` or the
directory given by `--scaffold-dir <path>`. An unknown kind is rejected before
anything is written; if the scaffold fails after the rule is saved, the message
says so. In the TUI, when the repo looks like TypeScript (`package.json` or
`tsconfig.json`) or Go (`go.mod`), a select offers the detected kinds after the
rule is written, with "Skip (judgement rule only)" first.

## `/rules scaffold`

```text
/rules scaffold <typescript|go-ruleguard|go-analysis> <rule-name> [--dir <target>]
```

Writes the lint-rule scaffold alone (default `--dir`: `.pi/lint-rules/<rule-name>`).
It never overwrites existing files. The engine is `shared/lint-scaffold.mjs`,
also behind `packages/quality/scaffold.mjs`.

Requires `TYPESAFE_API_KEY` for `/rules add` (same as `lint_change`).

## `lint_change`

Checks the diff against preferences written in AGENTS.md: unnecessary complexity,
extra scope, weak tests and similar concerns. Ordinary linters and type checks
still handle mechanical rules.

| Rule | What it asks |
| --- | --- |
| `overengineered` | Would a senior engineer call this more complicated than the problem requires? |
| `unrequested_abstraction` | A new seam (module, interface, generic or registry) that nothing calls for |
| `speculative_scaffolding` | Code for a requirement that does not exist yet |
| `unnecessary_dependency` | A package or helper for something stdlib, platform, or installed already covers |
| `scope_creep` | Changes the task did not ask for (needs `task`) |
| `narrating_comment` | An added comment that restates the next line or narrates the edit instead of recording a reason or constraint |
| `weak_tests` | Added tests that would pass with the change reverted |
| `message_matches_diff` | The subject describes something the diff does not do (needs `message`) |
| `single_concern` | More than one logical change (needs `message`) |
| `commit_type_correct` | `fix`/`refactor`/`feat` does not match the kind of change |

The subject's mechanical shape is checked in code, not asked: a model applying
a regex is how a lint starts disagreeing with itself. A missing type, a capital
letter after the colon, a trailing period and a `BREAKING CHANGE` footer with
no `!` are reported by `conventionalProblems`.

Thresholds live beside each rule in `rules.mjs`. A rule that needs a commit
message, a task statement or test files is left out of the request, since a
question answered from nothing comes back as a confident "no".

### User rules (`.agents/rules`)

A repository under review can add judgement rules beside AGENTS.md: one Markdown
file per rule at `.agents/rules/<name>.md`. Each valid file becomes one more
yes/no question asked about the diff in the same shape as the built-ins above.
Missing `.agents/rules` means no extra rules; a malformed file is skipped with
a warning that names the file (printed as its own line in `lint_change` output).
Built-in rule ids win when a user file reuses a name.

Frontmatter fields:

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Rule id, kebab-case, at most 80 characters |
| `subject` | yes | Short label shown on a finding line |
| `requirement` | yes | What the diff must satisfy |
| `purpose` | yes | Why the rule exists; included in the question |
| `applicability` | no | When to ask: `message`, `task`, or `tests` (same as built-in `requires`) |
| `enforced-by` | no | Native lint that already covers the rule, as `tool:rule` (e.g. `oxlint:local/no-foo`). When set, `lint_change` does not ask Jev about that rule and prints `enforced-by: <name> — <tool:rule>` in the output |

The body after the frontmatter is optional context or examples. Set `enforced-by`
once the repository ships a native linter rule for the same requirement.

Example:

```markdown
---
name: no-drive-by-format
subject: unrelated formatting mixed into a functional change
requirement: Do not reformat or reorder code outside the lines the task touches
purpose: Keep review focused on what changed for a reason
enforced-by: oxlint:local/no-drive-by-format
---

A whole-file prettier pass on a one-line fix is a violation.
```

The diff is cut at 45,000 characters (the state limit is 60,000) and the output
says when that happened, because a silent cut reads as a clean judgment.

## `blast_radius`

No model call. Finds every exported function, const or class the diff adds, removes
or edits (a hunk's enclosing definition counts, so a body-only edit is caught),
resolves TS/JS importing callers through `shared/import-graph.mjs` (including
re-export chains) while falling back to `git grep -w` for non-JS files or files
with unresolved/dynamic imports, and lists the caller files outside the diff.
A symbol no test file mentions is called out. It names the callers; proving the
change safe for them is still a run. Reads the diff with explicit `a/` `b/`
prefixes because `diff.mnemonicPrefix` changes the headers it parses. Checks the
first 25 definitions.

## `/preflight` and `change_health`

Read-only pre-flight health check in a single local pass (no edits, no model
calls). Defaults to `worktree`: everything changed since `HEAD`, staged and
unstaged edits and new untracked files alike (read through a temporary index and object store). `staged` checks only the index, and a git ref (`range`)
checks everything since that ref, untracked files included:

```text
/preflight [worktree|staged|<ref>]
change_health({ scope?, ref? })
```

Composes:

- **Changed files + blast radius**: changed file summary, symbol callers and
  file-level importers via `shared/import-graph.mjs` (with `git grep -w` fallback).
- **Affected tests**: test files changed directly or importing changed files
  directly or transitively.
- **Debug markers**: leftover `[DEBUG-` markers in added diff lines.
- **Lowered-bar / shortcuts**: `.skip(`, `.only(`, `@ts-ignore`,
  `@ts-expect-error`, and bare `eslint-disable` / `oxlint-disable` comments
  without a `-- <reason>` explanation in added diff lines.

Returns a scannable checklist with an overall status of `CLEAN` or `ATTENTION`.

### It runs by itself

When a run that edited files is about to finish, the same local pass checks what
changed since the run started, including anything committed along the way. It says
nothing unless it finds one of these in a file the agent edited:

- a leftover `[DEBUG-` marker (left to done-gate when that already spoke);
- a `.skip(`, `.only(`, `@ts-ignore`, `@ts-expect-error` or unexplained lint disable;
- an exported function that other files use and no test mentions, in a repository
  that has tests.

A finding buys the agent one more turn to fix it or say why it is fine. Each finding
is raised once per session, and at most once per run. It makes no model call of its
own. It stays silent for aborted runs, plan mode, `/until` and `/climb` loops and
subagents, and when the pass takes over eight seconds. `PI_CHANGE_CHECK=off` turns it
off. Files changed only through a shell command are not covered.

## `verify_findings`

Review findings that quote their code are checkable by string comparison: if the
quoted text is not in the diff, the finding is about code that is not there and
no judgment is needed. The survivors are asked two questions each, in one
request:

- `support_N`: does the diff show the defect the finding names?
- `severity_N`: nitpick, worth fixing, or blocking?

Output is strongest first, each line carrying support, severity and whether the
quotation was found. Dropped findings are listed separately with the reason.

## `rerun_findings`

The run-proven half of `/interrogate`. Each `adversary` child ends its report
with a fenced `json` block of findings, each naming a `command` that exits
non-zero while the defect is present. The tool takes those reports unedited,
with the worktree each adversary ran in, and runs every command again:

```text
rerun_findings({ reports: [{ source, cwd, text }], timeout? })
```

- A command that exits 0 on rerun is dropped, whatever the report says. One
  that exits non-zero is kept with the exit code and the last 30 lines of the
  rerun's own output; the adversary's pasted `observed` text is never shown.
- The same command from two adversaries is one finding with both sources.
- A command that is blocked, times out (60 s default, 120 s cap) or is aborted
  is dropped with the reason. At most 20 commands run per call.
- A `cwd` that is not an absolute directory, or a report with no trailing
  `json` block, is listed as unread rather than guessed at.
- The output ends by saying that a non-zero exit proves a failure, not that the
  failure breaks the intent. The skill makes the parent judge that part.

**Execution path.** Each command runs as `cd '<cwd>' && <command>` through
`ctx.executeTool("bash", …)`, the way `diagnosis_checkpoint` and
`measure_command` run theirs. Nested calls go through the same `tool_call`
hooks as a model-typed command, so `guardrail` sees and can block each one.
This was chosen over a restricted runner confined to the worktree: a runner of
its own would have been a second command policy beside guardrail, and the
model-supplied command would have bypassed the one users configure. The `cd`
is a starting directory, not a sandbox; containment is guardrail's. Because
it executes commands, the tool is annotated destructive, so plan mode does
not treat it as read-only.

## Configuration

Shared with `pi-typesafe`: `TYPESAFE_API_KEY` (or `LORE_TYPESAFE_API_KEY`, or
`typesafe.apiKey` in the lore config), `TYPESAFE_MODEL`, `TYPESAFE_BASE_URL`,
`TYPESAFE_TIMEOUT_MS`. See `shared/systemone-config.mjs`. Inside Pi the request uses
`classify()` when a TypeSafe classifier is registered.

## Tests

`npm test`: `packages/review/test/*.test.mjs` covers routing, the mechanical
subject checks, quote extraction, the deterministic drop, `/rules add`
duplicate checks (stubbed Jev), and the rerun's keep/drop rules with a real
shell behind a stubbed bash tool. The network is stubbed;
`scripts/jev-questions.test.mjs` drives the question sets through the
production validators.

## Interactive review pane

Run `/view demo` to try two sample findings without a provider call. After a
`verify_findings` run, `/view review` opens the latest findings saved on the current
branch. Select findings and use **Discuss selected in Pi** to append them to
the current editor draft. Tab moves between controls and Space selects a box.

This fixed HTML prototype requires `terminal-browser` on PATH and a terminal
that supports its right-hand split. The kilaaks Brewfile installs it with the
Homebrew cask `terminal-browser` (`brew install --cask terminal-browser`). It
opens with `terminal-browser open <url> --split right --no-merge`. On a release
that no longer accepts `--no-merge`, the same command is tried again without
the flag. Current terminal-browser (stable 0.16.6 and `main`) rejects
`--app-mode`, because app mode was removed, so the viewer does not pass it.
The page uses the full pane width, and prototype previews sit in a responsive
grid. Pi serves the page on loopback until you reopen the view or leave the
session. Run the viewer and Pi on the same host.

If `terminal-browser` is missing or the split cannot open, Pi keeps the usual
warning and adds `Open <url>`, an OSC 8 hyperlink whose visible text is the
loopback URL. The loopback server stays up so that link still loads the page;
it closes when the view is reopened or the session ends.

On Rex, a successful selection closes the dedicated viewer split if it still
contains only that view. Draft actions only update the Pi editor; they do not
send the message. Failed selections and shared browser panes stay open.

For a design comparison, ask Pi to use `compare_designs` with two to four
approaches. The model chooses a table or cards and supplies the benefits and
trade-offs. Plain `/view` opens whichever was saved last, a comparison or a review.
Open `/view-design` (or `/view compare`), choose one approach, and press **Plan the
first slice** to draft a follow-up. Each branch remembers its latest comparison.
This pane loads the OpenUI 0.2.4 browser bundle and stylesheet from jsDelivr.
If offline, expand each option’s trade-offs and use the same selection form.

### Interactive responses

The model can open an interactive answer during an ordinary conversation when a comparison or choice warrants it. With the router enabled, Jev can recommend a pane or a conversation reply for this turn. It shares the task-type request when one is already due. On other eligible turns it makes one presentation judgment. An uncertain or unavailable judge leaves the choice to the model. Use `/present <question>` to request one explicitly. For example, try
`/present Explain how a durable task resumes after a crash. Include the recovery steps and two follow-up questions.`
In the Pi TUI, the response opens automatically in a terminal-browser split once
saved. Choose a follow-up to draft it in Pi. Use `/view response` to reopen it. Plain `/view` opens the latest saved pane of any kind.
The model can combine paragraphs, numbered steps and tables. The page also
contains a local HTML rendering for use when OpenUI’s CDN is unavailable.

Ask for website prototypes in ordinary language. Pi can write up to eight distinct
self-contained HTML files, then present the actual pages in one gallery. Each
preview supports inline styles, inline scripts and embedded images. **Full size**
expands that preview in the pane. Select a design, optionally add a note, and
press **Use selected prototype** to send the choice to Pi. The message identifies
the workspace-relative filename and SHA-256 of the previewed bytes. The session
keeps a snapshot so a resumed gallery shows what you originally compared.
Selection records a preference. Pi continues building when the original task
already called for implementation.

Research answers can mix sourced bar charts, directed architecture diagrams,
text, tables and steps. Each chart carries its unit, values and source.
