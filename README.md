# pi-extensions

A personal collection of extensions for the [Pi coding agent](https://pi.dev).
The extensions cover planning, code search, background jobs and agent activity.

## Requirements

- **Pi 1.4.0 or later.** The collection relies on that version's fixes for
  concurrent extension dialogs. The smoke test rejects older hosts.
- **Install the collection together.** Some extensions import helpers from their
  neighbours. Removing individual package directories can break others; see
  [Package dependencies](#package-dependencies).
- Extensions are plain TypeScript loaded by pi, with no build step. Runtime
  imports use Node built-ins, pi's `typebox` and, for subagents, the host SDK.
  Local verification also needs the development dependencies installed below.

## Install

Clone into pi's global extensions directory and install the local tooling:

```sh
git clone https://github.com/matt-riley/pi-extensions ~/.pi/agent/extensions/pi-extensions
cd ~/.pi/agent/extensions/pi-extensions && npm install
```

Run `/reload` in pi, or restart it. Pi discovers the extensions through the root
`package.json`; you do not register each package separately.

`npm install` also makes `typebox` available to the local verifier. Without it,
`npm run verify` cannot load several entrypoints outside the pi host.

Try `/ui` to find commands, `/plan` to work through a change without editing, or
`/files` to insert a file reference into your prompt. Subagents stay off until
you enable them with `/subagents on`; Pi remembers the choice.

To update:

```sh
git -C ~/.pi/agent/extensions/pi-extensions pull
npm --prefix ~/.pi/agent/extensions/pi-extensions install
```

Then `/reload` again. Restart pi if an already-loaded helper remains cached.

To check local registration from the collection directory:

```sh
npm run verify                 # offline: entrypoints and local skills
npm run verify -- --live       # also makes one real TypeSafe request
```

The offline check uses a stub host: it proves registration, not that tools run
correctly in pi. See [Verifying pi extensions](./docs/verification.md) for the
full checks. Features backed by TypeSafe need credentials; their package pages
explain setup and what happens without a key.

### Prompt templates and workflow skills

The clone above loads **extensions**, but not their prompt templates or skills.
To use commands such as `/review`, `/debug` and `/workflow`, merge these entries
into `~/.pi/agent/settings.json` without replacing your other settings:

```json
{
  "prompts": ["~/.pi/agent/extensions/pi-extensions/prompts"],
  "skills": ["~/.pi/agent/extensions/pi-extensions/.agents/skills"]
}
```

Reload pi after changing settings. Without these entries, the prompt commands
are unavailable even though the extensions load. Installed Pi packages load
these resources from the root manifest instead of explicit paths.

Seven bundled skills support the prompt templates:

| Skill | Entry points | Purpose |
| --- | --- | --- |
| `implementation-review` | `/review`, `/pr` | Find defects in a change without editing it. |
| `test-driven-development` | `/test`, feature/bug work | Test observable behaviour, including failures and edge cases. |
| `interface-design` | `/design`, `/refactor` | Simplify module boundaries; `/design` proposes without editing. |
| `interrogate` | `/interrogate` | Several models try to break a change; only findings whose command fails again on rerun are reported. Needs subagents on. |
| `arena` | `/arena` | Competing candidates on different models in their own worktrees; pick a base by rubric and graft. Needs subagents on. |
| `swarm` | `/swarm`, `/simplify` | Fan a check out to parallel children; a missing or malformed result is a gap, never a pass. Needs subagents on. |
| `lint-rules` | `/garden`, `/quality` | Turn recurring smells into native lint rules with pass/fail fixtures. |

One more bundled skill, `ui-review`, has no prompt of its own. It reviews web screens for the habits that make an interface look AI-generated, deleting before adjusting, and lets the site's own design tokens and decisions win. It is about visual screens; `interface-design` is about module boundaries and public APIs.

`/skill-search <task>` finds a local skill and prepares a prompt for you to
review. `/workflow <task>` guides the agent through investigation, implementation,
verification and review; it does not grant permission to push, publish or deploy.

`skill_select` and `scripts/skill-search.mjs` can also find the bundled skills
from other working directories. Other applications' skill roots are searched
only when explicitly included through `PI_SKILL_LIBRARY` or `--root`. Keep
project-specific skills in that project's `.agents/skills/`.

## Configuration

Extension settings live in a separate JSON file rather than Pi's `settings.json`, with a generated JSON Schema checked in CI (`schemas/settings.schema.json`):

- **User settings:** `<agent-dir>/pi-extensions.json` (usually `~/.pi/agent/pi-extensions.json`, honouring `PI_CODING_AGENT_DIR`).
- **Project settings:** `<cwd>/.pi/pi-extensions.json`, read **only** when Pi marks the folder trusted (`ctx.isProjectTrusted()`). Untrusted and unknown-trust folders are ignored.
- **Precedence:** defaults < user `pi-extensions.json` < trusted project `.pi/pi-extensions.json` < deprecated `PI_*` / `TYPESAFE_*` environment variables.
- **Secrets stay out of JSON:** keep `TYPESAFE_API_KEY`, `LORE_TYPESAFE_API_KEY`, `OPENAI_API_KEY`, and `DEEPSEEK_API_KEY` in environment variables (or lore's existing key file).

```json
{
  "$schema": "https://pi-extensions.mattriley.tools/schemas/settings.schema.json",
  "footer": {
    "meter": true
  },
  "quality": {
    "breakpoint": true,
    "breakpointThreshold": 0.5,
    "breakpointCooldown": 3
  },
  "webFetch": {
    "defaultFormat": "markdown",
    "useGh": true
  }
}
```

Existing `PI_*` / `TYPESAFE_*` environment variables and `web-fetch`'s legacy keys in Pi's `settings.json` continue to work during migration. Regenerate the schema after changing `shared/package-settings.mjs` with `npm run schema:generate`.

## Extensions

| Package | Use it for |
| --- | --- |
| [`pi-quality`](./packages/quality/README.md) | `/quality --scan` reports without queuing edits; `/quality`: run `crap` and `deadwood`, then ask the agent to remove repository-wide code smells and add native lint prevention. TypeScript and Go rules start from `packages/quality/scaffold.mjs`. |
| [`pi-agents`](./packages/agents/README.md) | `/agents`: create or improve an `AGENTS.md` in a directory, keeping the guidance already there. `/prose-audit`: report, without editing, which loaded instructions are dead, enforceable or prose. |
| [`pi-affected`](./packages/affected/README.md) | `/affected`: name the test files that can reach your changes, with the gaps and a package-level fallback. Runs nothing. |
| [`pi-architecture`](./packages/architecture/README.md) | `/architecture`: check directory-boundary rules from a JSON file and report import cycles, with coverage gaps listed. |
| [`pi-docs-drift`](./packages/docs-drift/README.md) | `/docs-drift`: say which READMEs, docs and AGENTS.md files describe code that changed after their last commit, or "can't tell". Read-only. |
| [`pi-doctor`](./packages/doctor/README.md) | `/doctor`: read-only report of Pi and Node versions, the tool registry, router.json and agent files. |
| [`pi-exit`](./packages/exit/README.md) | `/exit`, with the same graceful shutdown as `/quit`. |
| [`pi-plan-mode`](./packages/plan-mode/README.md) | Work through a change in read-only mode, with an editable plan before implementation. |
| [`pi-web-fetch`](./packages/web-fetch/README.md) | Read web pages, search the web, and fetch GitHub content without opening a browser. |
| [`pi-code-search`](./packages/code-search/README.md) | Map a codebase, search its contents, and follow symbols to their definitions. |
| [`pi-typesafe`](./packages/typesafe/README.md) | Ask structured questions of TypeSafe's Jev model and get probabilities rather than prose. |
| [`pi-skill-select`](./packages/skill-select/README.md) | Find a relevant local skill without loading the whole catalogue. |
| [`pi-diagnosis-nudge`](./packages/diagnosis-nudge/README.md) | Nudge the agent to check its diagnosis; pause edits after two failed revised checks. |
| [`pi-done-gate`](./packages/done-gate/README.md) | Remind the agent to check unverified code changes before it calls the work done, and to give you commands that work as written. |
| [`pi-deslop`](./packages/deslop/README.md) | Flag machine-writing patterns in prose the agent just edited, and check the rewrite with TypeSafe. `/deslop` rewrites existing prose, and code comments when you ask. |
| [`pi-trail`](./packages/trail/README.md) | Keep an append-only decision trail with checked evidence pointers (`decision_log`), and audit it with `/trail`. |
| [`pi-findings`](./packages/findings/README.md) | Keep an audit's findings in a checklist that survives restarts, and send the agent back while the ones it is fixing are still open. `/findings` lists them. |
| [`pi-until`](./packages/until/README.md) | Keep the agent working until your check passes, or until a metric reaches a target one measured change at a time (`/climb`), within a limit you set. |
| [`pi-guardrail`](./packages/guardrail/README.md) | Check risky tool calls, ask for approval when needed, and refuse catastrophic operations. |
| [`pi-router`](./packages/router/README.md) | Route tasks to models, with optional escalation for harder work, and pin a task playbook with `/playbook`. |
| [`pi-prompt-coach`](./packages/prompt-coach/README.md) | Rewrite a rough request with a hosted model, then check that it still asks for the same thing. |
| [`pi-subagents`](./packages/subagents/README.md) | Delegate separate tasks to child agents, with live progress and controls; writers can run in parallel, each in its own worktree. Off until `/subagents on`, which is remembered. |
| [`pi-review`](./packages/review/README.md) | Review a diff, find affected callers, and open interactive answers, design comparisons or findings in a terminal-browser pane. Checks each edit run for untested shared code and shortcuts before it finishes. |
| [`pi-watch-pr`](./packages/watch-pr/README.md) | Check a pull request's CI, merge state and unresolved reviews in one report. Watches the PRs the agent opens and wakes it for review threads, comments, failed CI or a merge. `/pr-auto` lets it fix and push, or merge, one PR without asking. |
| [`pi-jobs`](./packages/jobs/README.md) | Run background commands, follow their logs, and take over an interactive terminal. |
| [`pi-workbench`](./packages/workbench/README.md) | Find commands and files, browse changes, and recover a saved prompt draft. |
| [`pi-footer`](./packages/footer/README.md) | See your project, branch and work state; inspect usage and costs on demand. Optional model-visible cost/context meter, off by default (`PI_FOOTER_METER=1`). |
| [`pi-toasts`](./packages/toasts/README.md) | Show extension notifications as temporary cards instead of permanent chat rows. |
| [`pi-decision-rows`](./packages/decision-rows/README.md) | Show the router, Jev, verifier and prompt-coach decisions this collection saves as compact transcript rows. |
| [`pi-emphasis`](./packages/emphasis/README.md) | Draw `[[Done]]`-style status pills, label icons and colored bold in replies, mark claims made over unchecked edits and paths that do not exist, and teach the agent to write them. Display only. |
| [`pi-drift`](./packages/drift/README.md) | Tell the agent which files changed outside the session, so it re-reads them instead of overwriting from memory. |
| [`pi-recover`](./packages/recover/README.md) | On resume of a cut-off session, tell the agent what finished and what may have partly run, and not to repeat a step before checking. |
| [`pi-safe-compact`](./packages/safe-compact/README.md) | Carry selected context into a shorter session, with native compaction as a fallback. |
| [`pi-checkpoint`](./packages/checkpoint/README.md) | Snapshot the working tree before mutating turns with lightweight git trees, inspect changes (`/diff-turn`), and revert cleanly (`/undo`). |
| [`pi-budget`](./packages/budget/README.md) | Set optional per-run turn, token, or cost caps (`/budget`) that pause and ask before continuing. |

## Development

Run these from the repository root:

| Command | What it checks |
| --- | --- |
| `npm run check` | Conventions, types, lint, formatting, unused code and the test suite. |
| `npm run lint` | oxlint correctness rules; warnings fail too. |
| `npm run format` | Format code and JSON with oxfmt. Markdown is excluded. |
| `npm run knip` | Unused files, exports and dependencies. |
| `npm run fallow` | Dead code, cycles and dependency hygiene. `fallow:report` also reports duplication and complexity. |
| `npm run coverage` | Unit tests, registration checks and the real-Pi smoke under Node's LCOV reporter. Requires pi on PATH. |
| `npm run tlc` | Model-checks the TLA+ specs in `specs/` with TLC. Needs Java 11+; dev and CI only. |

Tooling is development-only. Rule exceptions belong beside the rule they disable,
with a reason. Prompt references to bundled skills are checked by
`npm run check`, without relying on a home-directory skill installation.

### Model checking

`specs/` holds TLA+ models of the state machines that unit tests cannot walk
exhaustively. The first is the `/climb` run lifecycle; see
[specs/climb-lifecycle](./specs/climb-lifecycle/README.md) for what it checks,
its bounds and its known counterexamples. `npm run tlc` downloads a pinned,
checksummed tla2tools.jar into `.cache/` and runs TLC on every config; CI runs
the same script. Java is never a dependency of any extension.

### Package dependencies

Package directories are not independent installations. These are the main links
between them:

- **workbench**'s optional planning, subagent and footer actions appear only
  when those commands are loaded. It, code-search and several other packages
  share the repository file inventory in `shared/inventory.mjs`.
- **jobs** uses **workbench** text sanitization. Jobs, diagnosis-nudge and done-gate
  recognize check commands through `shared/check-command.mjs`; their evidence and
  process lifecycles remain separate. Both gate packages test against **jobs**.
- **affected** and **architecture** use **code-search**'s TS parser with the shared import graph.
- **doctor** uses **router** configuration and **subagents** discovery to diagnose the same formats the runtime loads.
- **plan-mode** uses **subagents** child spawning and cross-family selection; both packages consult **router** for the physical parent model.
- **typesafe** uses **guardrail**'s path policy.
- **plan-mode** uses **web-fetch** for `plan_fetch_url`. It retains tools by
  runtime annotations, not a sibling-name list; `readOnlyHint: true` is trusted
  only for tools registered by this collection.
- TypeSafe-backed packages and the `scripts/` classifiers share the client in
  `shared/systemone*.mjs`: configuration, validation, transport and session
  accounting. In pi it uses `classify()` when a TypeSafe model is registered;
  standalone scripts use HTTP. Local `jev-decision` entries record answers,
  latency and outcome, not state or question text. See [pi-typesafe](./packages/typesafe/README.md).
- **plan-mode** and **subagents** share the read-only bash policy.
  **plan-mode** and **guardrail** share a quote-aware shell parser and a dialog
  queue, so simultaneous approval dialogs do not stack and hang.
- **emphasis** reads **done-gate**'s unchecked-edit spans through
  `shared/evidence-state.mjs` (neither imports the other) and checks reply paths
  with `shared/stalepaths.mjs`, which **subagents** also uses. Without
  done-gate, claim pills are drawn as written.

The other packages import only their own files and `shared/`, not sibling
packages. Most host SDK imports are type-only; subagents also loads the host's
session APIs at runtime.

### Classifiers

These scripts return advice without applying changes. Tests inject a fake judge;
if a real request fails, the script reports that it could not judge.

| Script | What it decides |
| --- | --- |
| `scripts/ci-triage.mjs` | Classify a CI failure as flaky, regression, infra, configuration or dependency, with confidence. Used by `/triage --ci`. |
| `scripts/promote-corrections.mjs` | Suggest a durable fix for a repeated correction: architecture, types, test, lint, guardrail, guidance, prompt or none. Used by `/mine`. |
| `scripts/memory-check.mjs` | Check a proposed memory for duplicates, contradictions or refinements. Used by `/retro`. |

## Related

- [Verifying pi extensions](./docs/verification.md): what each check proves and misses.
- [Keeping skills lean](./docs/skill-diet.md): the checklist for trimming a `SKILL.md`.
- [Applying the Pi workflow research](./docs/archive/research-application.md): the design decisions behind discovery, usage and workflow commands.
- [Pi's sandbox example and this collection](./docs/sandbox-integration.md): what would be needed for OS-level isolation; not an enabled feature.
- [Bounded workflow outcome pilot](./docs/archive/workflow-evaluation.md): a small recorded experiment, including its limits.
- [matt-riley/lore](https://github.com/matt-riley/lore): local-first memory for the Copilot CLI and pi, installed separately.
