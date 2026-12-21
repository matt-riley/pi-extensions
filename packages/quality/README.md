# pi-quality: clean up code smells and prevent recurrence

Run `/quality` in a Git repository. This starts an **editing workflow** in the
active coding agent, like `/agents`; it is not a read-only review or a promise
that a repository can be proven smell-free. It operates on the repository where
you invoke it, not just this extension collection. No startup or settle hook
runs checks or changes repositories automatically.

For an audit, use `/quality --scan`. It runs the same scanners and reports failures or unsupported languages, but never sends a cleanup request to the agent. Bare `/quality` keeps the editing workflow.

The agent can run the same read-only scan through the deferred `quality_scan`
tool (`LOCAL_READ`), which returns summary text alongside structured `details` /
`structuredContent` (including parsed `summary` and `findings` per scanner)
without queuing an edit prompt or calling `sendUserMessage`.

## Local feedback

At `agent_settled`, quality appends a `quality-feedback` session entry only for a
done-gate task or likely correction. It stores entry IDs and categories, not text,
commands or output. A correction points to the preceding user task. No model,
extra turn, command execution, policy change or automatic edit is involved.

```sh
node scripts/mine-transcripts.mjs --feedback --all
```

Use `--since 30`, `--project NAME` or `--dir DIR` to narrow history. Each UTC
month counts distinct tasks per signal on the last recorded branch. `recurring`
shows totals for signals seen on at least two tasks across the selected months.
Gate outcomes use the last recognized bash result after the last reminder,
including individual Codemode calls in recorded order. These are tool outcomes,
not proof of coverage or wall-clock ordering of concurrent calls.
The report reclassifies successful check-like commands before the reminder with
today's parser, never running them. Saved misses replay by result ID (and original
Codemode call index), even outside today's runner shortlist. They can be
`now-recognized` or `still-missed`; older sessions infer outcomes and
`possible-miss` candidates.
Review these heuristics before adding a regression test or confirming a preference.

## Initial measured scan

The command finds the Git root and inventories tracked and nonignored untracked
files. In repositories with JS/TS, Go, Rust or Lua sources, it executes both
installed CLIs independently, without a shell, from that root:

```sh
crap . --format json --fail-above
deadwood . --format json --fail-on high
```

These interfaces were checked against installed `crap 0.1.6` and `deadwood 0.1.2`
and the tools’ sibling source repositories. Both binaries must be on `PATH`.
Missing tools, invalid JSON, killed processes, incomplete analysis and unexpected
exit codes and zero-file scans are errors, not clean scans. One failure does not prevent the other
scan. Each gets a two-minute deadline and a 128 KiB combined process buffer;
presentation is capped at 16,000 characters per tool and marked when truncated.
CRAP uses its native coverage discovery. Missing/unmatched coverage is an
unmeasured risk upper bound, not measured zero coverage.

No Git root means no cleanup request. Other languages still get a native-tooling
cleanup request, but these two CLI scans are explicitly skipped. Source detection
is a language hint, not proof that every file is analyzable; tool versions,
configured entrypoints, generated code, host-provided dependencies and coverage
matching must be checked during the workflow.

## Agent-driven remediation and prevention

The report is passed to the active coding agent as a follow-up request. It asks
for repository-wide cleanup: dead code/dependencies, complexity, duplication,
unsafe type escapes, swallowed errors, needless abstractions, weak tests,
suppressions and stale/redundant comments. Findings must be substantiated against
callers and runtime conventions before changes. Existing user edits and public
behavior must be preserved.

The workflow reuses the repository’s installed native lint/type/test tools,
adds missing mechanically checkable rules with positive and negative fixtures,
and wires prevention—including both applicable CLIs—into its normal check and
existing CI gate. It requests an independent final check and reruns after the
last edit. It forbids lowering thresholds, blanket exclusions or suppressions,
and requires approval before installing dependencies/tools, removing public
APIs, publishing or changing global Pi configuration.

The coding agent makes the edits. Inspect the resulting changes and raw
verification output before treating the task as complete.
A missing tool or unsupported analyzer may leave an explicitly reported gap.
No model, including the active coding agent, can guarantee complete removal of
all possible code smells.

## Documentation and comment rules

Comment classification must use the target language’s parser and declaration/type
information, not a prefix or symbol-name regex. Go documentation attached to
packages, declarations, fields and methods, JSDoc, Rust docs, Python docstrings,
licenses, directives and non-obvious rationale are preserved. Stale documentation
should be corrected, not deleted to silence lint.

For contextual review the agent can use the collection’s existing `typesafe_ask`
tool: ask separately about factual support and added information, consume a
validated closed result shape, and preserve uncertain comments. Type-safe output
checks structure, **not factual accuracy**. No paid/network judge belongs in a
required deterministic CI gate; a model score alone never authorizes deleting
documentation. Missing credentials or evidence must be reported, not guessed at.

This collection itself now runs `npm run lint:comments` in `lint` and `check`.
Its dev-only, strictly type-checked TypeScript AST rule in
[`scripts/comment-lint.mjs`](../../scripts/comment-lint.mjs) catches exact narration
of simple return, increment/decrement and call statements. It preserves JSDoc and
uncertain prose and does not parse other languages as JavaScript. It is a narrow
mechanical rule, not a semantic usefulness or documentation-truth classifier.
It can also check another Git repository explicitly:
`node <collection>/scripts/comment-lint.mjs <repository-root>` (using this
collection’s development-only TypeScript parser). For durable target CI, prefer
its native linter or a repository-local rule, not a path into a personal install.
Native rules for other repositories are built in those repositories by the
workflow, rather than silently installing a JS toolchain everywhere.

`/garden` complements this: sample recurring shortcuts, propose native lint rules
with legitimate passing cases, then implement and verify only after approval
using the bundled `lint-rules` skill. That skill starts TypeScript and Go from
the scaffolds below.

## Breakpoint tidy-up suggestion (off by default)

`PI_QUALITY_BREAKPOINT=1` turns on an opt-in suggestion based on the CMU
"Evaluating Code Slop in Long-Horizon Coding Agents" paper
([arXiv 2612.01914](https://arxiv.org/abs/2612.01914)). In that paper a monitor
asked, during the run, whether the agent had just finished a meaningful subtask
and reached a natural breakpoint, and cleaning up at those breakpoints reduced
slop more than one cleanup at the end or a fixed schedule.

How it works here:

1. Each user input starts a user turn. The working tree is fingerprinted
   (`shared/revision.mjs`) as the baseline.
2. At `agent_end`, the turn counts once as a finished user turn, however many
   low-level runs (retries, queued follow-ups) Pi ran inside it. An errored run
   that Pi may retry is left open; an aborted run is skipped.
3. If the tree changed since the input (or, when it cannot be fingerprinted,
   a successful `edit` or `write` ran), Jev is asked safe-compact's **moment
   check**: was a unit of work just finished, is the agent mid-change, is it
   debugging? This is the same question set and code safe-compact uses to decide
   whether now is a clean place to compact, moved unchanged to
   `shared/jev-moment.mjs`. Its "task switched" questions are not sent, because
   at `agent_end` there is no next request to compare.
4. It is a breakpoint when `mid_flight` and `debugging` are both below 0.4
   (safe-compact's own cutoff) and `completed` is at or above the threshold.
5. At a breakpoint, one suggestion is queued for the next user prompt
   (`sendMessage` with `deliverAs: "nextTurn"`, which never starts a turn) and
   shown once with `notify`. It points to `/quality` or `/deslop code`. Nothing
   is rewritten automatically.

| Setting | Default | Meaning |
| --- | --- | --- |
| `PI_QUALITY_BREAKPOINT` | off | `1` turns the suggestion on. Anything else is off. |
| `PI_QUALITY_BREAKPOINT_THRESHOLD` | `0.5` | Minimum `completed` probability. **Untuned placeholder**: the cutoff safe-compact uses for the same answer. Set it later from the `jev-decision` log, as the guardrail thresholds were set with `scripts/judge-thresholds.mjs`. |
| `PI_QUALITY_BREAKPOINT_COOLDOWN` | `3` | Finished user turns to wait after a suggestion before another can be made. No Jev call is made during the cooldown. A guess, not a measurement. |

Every Jev call goes through the shared `askSystemOne` helper on the
`jev-1.16.0` pin and is recorded in the session's `jev-decision` ledger with
`feature: "quality-breakpoint"`. The ledger keeps answers, not the conversation
text, so tuning compares Jev's answers with later outcomes you label.

It fails open: no TypeSafe key, a timeout (8 seconds), or any Jev error means
no suggestion and no crash.

Cost: TypeSafe’s standard rate is $0.042 per million input tokens, output is free, and
there is no per-request fee
([docs.typesafe.ai/models](https://docs.typesafe.ai/models)). One request per
finished user turn that changed code, outside the cooldown. Comparing it on
and off in a live session needs Matt's yes for each run.

## Rule scaffolds

From this checkout, one command writes a sample rule and a fixture with one
passing case and one failing case. `<rule-name>` is kebab-case. The dev
dependency stays in the generated project.

```sh
node packages/quality/scaffold.mjs typescript <rule-name> --dir <target>
node packages/quality/scaffold.mjs go-ruleguard <rule-name> --dir <target>
node packages/quality/scaffold.mjs go-analysis <rule-name> --dir <target>
```

`typescript` writes a local plain `.mjs` Oxlint JS plugin registered through
`jsPlugins`, and a `node:test` fixture that uses `RuleTester` from
`oxlint/plugins-dev`. The generated plugin states that Oxlint JS plugins are
alpha and are not covered by semver, and that type-aware rules cannot be
written as JS plugins (`oxlint-tsgolint` is the built-in path).

`go-ruleguard` writes a gocritic ruleguard rule for a small syntactic pattern,
a golangci-lint v2 config, and a `go test` fixture. `go-analysis` writes a
`go/analysis` analyser for a rule that needs types, tested with `analysistest`
against `golang.org/x/tools` v0.52.0 (Go 1.26). The generated Go module includes
`go.sum` for those pins, because `go test` does not fill in a missing sum file.
Neither scaffold uses a golangci-lint module plugin, because those need a
custom binary.

Replace the sample pattern and keep both fixture cases. Merge the generated
config into the target repository’s existing check rather than replacing a
stricter one.
