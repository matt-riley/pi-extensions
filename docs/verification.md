# Verifying pi extensions

Start with the check that answers your question. A passing unit suite does not
prove that pi loads an extension, and a registration stub does not prove that a
tool works in the real host.

The full runnable recipe is [`.pi/verify/SKILL.md`](../.pi/verify/SKILL.md).
It covers setup, host/UI drives, expected results and cleanup. This page explains
what those checks establish, and where they stop.

## From a change to a decision

- **Feature or bug:** name an observable acceptance criterion; reproduce the defect before editing. Use affected tests for a fast first pass, then drive a real caller on the final patch. Stop when that witness and required checks pass, or identify the missing prerequisite.
- **Read-only review:** read the diff, callers and tests. Use `/quality --scan` for scanner evidence without queuing remediation. Prefer a specific incorrect result over a smell count. Stop with supported findings and omitted paths; do not edit.
- **Performance:** establish equal useful work, a green correctness gate and a budget before optimizing. Compare baseline and candidate on the same inputs and runtime using `measure_command`; retain raw trials, units and ranges. Stop at the target or budget. Report inconclusive overlap rather than a speedup.
- **PR handoff:** check the assembled patch after the last edit. Compare the observed PR head and required job steps, not merely the workflow conclusion. Stop on pending evidence or a human policy decision; readiness is not permission to publish.

Close each with the patch identity, command or interaction, raw observation, what it did not exercise, and why work stopped.

**Cross-language example:** `node .pi/verify/node-python.mjs` runs a Node consumer against good and defective Python CLIs. Both pass the same ASCII check. Only the good one satisfies the UTF-8 wire contract. A missing Python interpreter exits 77 (gap), not success. This tests one boundary, not model quality or general Python support.

## Choose a check

Run these from the repository root:

| Command | What it proves | What it does not prove |
| --- | --- | --- |
| `npm run check` | Conventions, types, lint, formatting, unused-code gates and tests pass. | That the real pi host loads or runs the extensions. |
| `npm run verify` | Every root-manifest extension registers through a stub; bundled skills are checked. | Event handling, tool execution or model behaviour. Missing TypeSafe credentials are informational offline. |
| `npm run smoke` | Extensions and resources work through a real pi RPC host with scripted local responses. | Real model judgment, external providers or interactive rendering. |
| `node .pi/verify/local-commands.mjs` | Skill search, empty-branch usage reports and `/workflow` discovery in the real host, without a listener or model calls. | Prompt expansion, nonzero usage accounting or the interactive skill picker. |
| `npm run coverage` | Unit, registration and smoke coverage through Node's LCOV reporter. | Coverage of unsupported or unmatched files, or hosted CI success. |

Smoke needs pi 1.4.0 or later on PATH (`PI_SMOKE_BIN` can name another executable).
Coverage needs pi too and supports Node 24+; generated coverage files are ignored
by Git. Run the final checks on the final revision, and distinguish local results
from hosted CI.

`npm run verify -- --live` makes one real TypeSafe request with your configured
credentials. It is opt-in, not part of the offline registration check.

## What the smoke exercises

The smoke loads all manifest extensions, bundled workflow skills and prompt
templates from an unrelated working directory. A local scripted provider drives
these paths:

- **Resource discovery:** skill and prompt loading/expansion, including
  `/workflow` and the five script-backed prompts; `/skill-search` and `/usage --json`
  without provider calls. `pi list` exposes the relocated collection path.
- **PR observation:** `watch_pr` reports ready only for the clean fixture, rejects
  missing checks, failed review retrieval and mixed-head evidence, and finds an
  unresolved thread on a later page. An isolated `gh` fixture checks targeting
  and pagination arguments; this does not exercise GitHub or live CLI pagination.
- **PR watching:** after a scripted `gh pr create`, a new review thread and then a
  merge each start a run that no prompt asked for. The one-second poll and the
  answers are fixtures; restart, back-off, give-up and per-PR approval are covered by
  `packages/watch-pr/test/`; no test pushes or merges a real PR.
- **Change check:** a scripted write with a `@ts-ignore` is sent back before the run
  settles. What a real model does with the finding is not tested.
- **Plan mode:** its four tools appear on entry and disappear on exit. A real
  `touch smoke-blocked` tool call is denied, and the file remains absent.
- **Subagents:** explicit opt-in and a completed scout through real child-session
  construction, with execution completion kept separate from task verification.
  An `isolation: "worktree"` worker writes in its own worktree under the agent
  dir, starting from the parent's uncommitted state, while the parent's tree
  stays untouched and the kept worktree stays in `git worktree list`. A
  `verifier` child's verdict is recorded with its patch id, and the next
  `watch_pr` adds a `verified:` line without changing its verdict. The fixture
  PR's head is not a local commit, so smoke sees `verified: unknown`; the
  yes/stale comparison is covered by `packages/watch-pr/test/verified.test.mjs`.
- **Deslop:** `/deslop existing file.md` forwards a meaning-preserving rewrite
  request, then scripted read/edit calls change only the existing fixture file.
  This proves command/tool wiring, not real-model editorial quality.
- **Agent instructions:** `/agents` requests repository-aware initialization;
  scripted read/edit/write calls create a missing `AGENTS.md` and improve an
  existing one that already has Commands, keeping the fixture’s existing guidance.
  This proves dispatch and tool wiring, not real-model editorial judgment.
- **Completion:** done-gate gives one extra turn for an unverified workspace edit,
  keeps its reminder out of the visible transcript, and ignores an outside write.
  `/until` resumes work until its target file exists.
- **Measurements and diagnosis:** controlled trials reject empty work. Two failed
  revised checks block native, shell and nested writes; an executed diagnostic
  observation releases the gate and a subsequent write succeeds.
- **Background jobs:** a real failed job reports its exit status/output; completion
  resumes the agent once without steering. The optional Jev watch uses redacted
  fixtures, and `notify: false` must not start another turn.
- **Semantic search and warnings:** deferred `find_code` runs through codemode;
  URL credentials are redacted at the TypeSafe HTTP boundary. A structured
  MCP-shaped fixture checks warning propagation without changing the schema.
  It is not an actual MCP transport test.

Missing capabilities, failed assertions and a 30-second RPC timeout fail the
smoke. Scripted model answers prove wiring, not the accuracy of Jev or the main
model. A watch hint is inference, not verification.

## Isolation and cleanup

Smoke copies the collection into a temporary path containing spaces, separate
from the workspace, and registers it as a filtered local package for `pi list`.
The extensions, skills and prompts are explicitly loaded from that copy. This
checks relocation and prompt wiring, not whether a model follows the discovery
instructions or whether an npm tarball contains the required files.

Smoke creates a temporary workspace and agent configuration, disables discovery,
MCP and startup networking, and serves scripted responses on loopback only.
It needs no provider credentials and incurs no external model cost. Children
use the same temporary agent directory. TypeSafe requests use the local fixture,
even if a registered classifier has a different catalog host; standalone
classifiers use HTTP against that same fixture.

The fixture supplies typed answers for semantic search and injection screening.
Other phases exercise the unavailable-judge fallback. Normal user settings and
sessions are untouched. Processes, servers and files are removed in `finally`;
forced termination can still leave a `pi-smoke-*` directory in the system temp
directory, so check cleanup after an interrupted run.

## When you need more than smoke

For UI or native terminal changes, use the real-terminal drives in the recipe
below. For an explicitly authorized live check, start pi in a disposable directory
with a separate `PI_CODING_AGENT_DIR` and only the intended provider credential.
Exercise the affected actions and record raw tool results and child completion,
not just a model's summary. A provider response alone cannot establish whether
a write was denied or a child ran.

## Project recipe

Target: record the requested base/head and `git rev-parse HEAD` before running.
For uncommitted work include staged, unstaged and untracked content identity;
subagent results provide `assessment.revision.fingerprint` when Git is available.
Any intervening edit invalidates earlier evidence for the final state.

| Step | Command / fixture | Expected observation |
| --- | --- | --- |
| Setup | `npm ci` only when dependency installation is authorized; otherwise use the existing installation | Node, dev tools and `pi` are available; report missing setup |
| Static and behavior checks | `npm run check` | Exit 0; all repository checks and tests pass |
| Registration | `npm run verify` | Every manifest entry registers; each owned workflow ranks for its sample task; no live TypeSafe call |
| Workflow resources | `npm run smoke` | The owned skills in `.agents/skills/` and review/test/design/refactor/interrogate/simplify prompts discover and expand in a fresh host outside this repo; no imported personal skill collection |
| Coverage and change risk | `npm run coverage`, then `crap packages/skill-select scripts --diff --coverage coverage/lcov.info` and `deadwood . --fail-on high` | Nonempty LCOV matches changed JS modules; inspect changed-function coverage, CRAP and unused-code findings. `deadwood` reports `complete:false` and exits 2 while `scripts/registration.mjs` imports an extension path from the manifest: read that as incomplete analysis, not a regression, and report tool limitations rather than scoring unmatched files as covered |
| Host startup and fixture | `npm run smoke` starts pi RPC and its disposable local provider | All manifest extensions load in the actual host |
| Failed-fix and measurement contracts | `npm run smoke` plus `node --test packages/diagnosis-nudge/test/checkpoint.test.mjs packages/done-gate/test/measurement.test.mjs` | Native/shell/nested mutations pause after two failed revised checks; executed checkpoint recovers; invalid evidence cannot unlock or generate a measurement report |
| Changed behavior | Smoke attempts `touch smoke-blocked` during `/plan start`, then exits and runs a child | The four plan tools are offered inside plan mode and gone after exit; the tool is blocked, file absent, real child completes; done-gate continues once, quietly, and not for an outside-cwd write; `/until` loops to its predicate |
| Jev question sets | Part of `npm run check`: `node --test scripts/jev-questions.test.mjs` | Every call site's questions pass the production validator against the state its caller builds; a case that silently asks nothing is itself a failure |
| Jev decision ledger | Part of `npm run check`: `packages/typesafe/test/ledger.test.mjs` and `scripts/judge-thresholds.test.mjs` | A call appends a local `jev-decision` entry and does not store state, question text, or the API key; a drifted reported model warns once; guardrail entries export to the replay-corpus shape without the command |
| Judgment quality, live | `node scripts/judge-live.mjs` | Exit 0 when every labelled case reached the judge; the labels are printed for a human to read, because a model's reading is a hypothesis and the wiring is what the unit tests prove |
| Judgment paths, live | `node scripts/judges-live.mjs` (or `--only <name>`) | Exit 0 when every judgment path reached its judge: review lint, findings verification, `web_answer`, plan review, CI triage, correction promotion. Each line prints what came back; the readings are a model on a fixture, not ground truth. Costs one real request per case, so it is not part of `npm run check` |
| Workbench/footer, real terminal | `node .pi/verify/workbench.mjs --upgrade` and `node .pi/verify/workbench.mjs --regular` | Exit 0 in both modes: isolated tmux terminal with real pi and Neovim, local scripted provider, footer upgrade/reload, live filter/select/cancel, recoverable drafts across reload, file references, non-editable staged/unstaged diffs, next/previous navigation with retained query/selection/scroll, read-only Neovim handoff, `/eixt` interception without execution or model calls, Unicode/narrow resize, and actual working -> ready state. No personal config or credentials; fixture/server/socket removed in `finally`. Does not prove every terminal forwards Ctrl+Alt identically or exercise Matt's Neovim plugins. The target is the current working tree and printed HEAD, not a hosted revision. |
| Background jobs, real terminal | `node .pi/verify/jobs.mjs` | Real Pi live logs, follow/scroll/resize/cancel, same-PTY input and detach/reattach, Ctrl+C to the program, explicit human line input, real failed exit status, and owned-process cleanup across reload/session/shutdown. Isolated tmux is only the test terminal, not an extension dependency; no personal config or model requests. |
| Cleanup | Smoke's `finally` closes processes/server and removes temporary files | No user config/session edits; report cleanup failure |

`deadwood.toml` declares the manifest entrypoints, the host-provided Pi SDK, the
Node builtin it misreads and the `mkdir` the coverage script uses; `deadwood .`
finds that config on its own, so a run no longer reports this collection’s
conventions as findings. The installed
`deadwood 0.1.2` still reports incomplete analysis for the manifest-driven import
in `scripts/registration.mjs`, and calls `@types/node` unused because it reads
imports rather than tsconfig `types`. Exit 2 is that incomplete analysis, not a
dead-code verdict: record the gap and use the repository’s Knip/Fallow gates
rather than adding dependencies or suppressions.

For quality changes, run `node .pi/verify/quality.mjs`: independent temporary
fixtures invoke the real `crap` and `deadwood` binaries, require a known complex
function and unused file to be reported, and check that the scan preserves source.
It also exercises the AST comment rule against narration and legitimate JSDoc.
`npm run smoke` additionally drives `/quality` through real Pi RPC and a scripted
read/edit, preserving documentation. This proves command/scan/agent wiring, not
real-model smell detection or the quality of a rule an agent writes later.
`packages/quality/test/scaffold.test.mjs` writes the TypeScript, ruleguard and
go/analysis scaffolds into a temporary directory and checks the generated files.
It runs a generated fixture only when that fixture’s toolchain is already
available: Oxlint at the pinned `oxlint/plugins-dev` version, Go for the
ruleguard fixture, and Go 1.26 or newer for the analysistest fixture
(`golang.org/x/tools` v0.52.0). Otherwise that run is skipped and the reason is
printed. This repository’s CI does not install Go or that Oxlint plugin API, and
the scaffold’s dev dependency stays in the generated project.
The native comment rule in this collection is deliberately JS/TS-only; target
repositories get their own native-rule implementation through the agent workflow.

Choose additional acceptance-specific checks for changes outside that smoke's
coverage. A green registration stub alone is insufficient. For UI/native work,
use an explicitly configured project verifier with those tools or report the
capability gap. No universal extra tool grant is implied by this recipe.
