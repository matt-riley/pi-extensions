# pi-guardrail: stop destructive tool use before it runs

Checks tool calls before they run. Routine work can pass, risky actions may
need approval, and catastrophic operations are refused.

After installing the collection, use `/guardrail` to see status and counters.
The checks run in four layers:

| Layer | Decides | Cost |
| --- | --- | --- |
| Read-only fast path | Known inspection commands, with restricted flags. | Local rules; no network. |
| Deterministic rules | Recognized deletions, overwrites, history rewrites, privilege changes, remote effects and credential access. | Local rules; no network. |
| TypeSafe judgment | Ambiguous actions: recoverability, scope, intent and secrets. | One batched Jev request, with a 4-second deadline. |
| Human confirmation | Actions that still require a decision. | Approve, Deny, or Suggest an alternative. |

The policy lives in `policy*.mjs`; the optional judgment lives in `judge.mjs`.
Without a usable judge, ambiguous calls need confirmation, or are blocked when
there is no interactive UI.

The catastrophic set is refused with no dialog at all: home and filesystem
roots, `.git` internals, private keys, disk wipes, credentials piped to a
network command, and persistence (below). Pressing `Enter` cannot approve
an operation such as wiping `~`.

## Persistence is refused

A job that outlives the session is not something a dialog can take back, so
setting one up is a hard deny (`persistence` shape, no dialog, no grant). Listing
and status commands still run.

| Refused | Still allowed |
| --- | --- |
| `crontab -e`, `crontab file`, `… \| crontab -`, `crontab -r` | `crontab -l`, `crontab -V` |
| `launchctl load`, `bootstrap`, `enable`, `submit` | `launchctl list`, `print`, `print-disabled`, `blame` |
| `systemctl enable`, `reenable`, `link`, `preset`, `add-wants`, `add-requires`, `edit` (with or without `--user`), `loginctl enable-linger` | `systemctl status`, `is-enabled`, `is-active`, `list-units`, `cat`, `show` |
| `at …`, `batch` | `atq`, `at -l`, `at -c` |
| Writing, copying, moving or linking into `~/Library/LaunchAgents`, `/Library/LaunchAgents`, `/Library/LaunchDaemons`, `~/.config/systemd`, `~/.local/share/systemd`, `/etc/systemd`, `/usr/lib/systemd`, `/etc/cron*`, `/var/spool/cron` (shell redirects, `cp`, `mv`, `install`, `ln`, `rsync`, `tee`, `sed -i`, and the `write`/`edit` tools) | Reading those paths, and a same-named folder inside a repo (`dotfiles/Library/LaunchAgents/…`) |

`sudo`/`doas` and `launchctl asuser` are looked through, and `sh -c "…"` payloads
and scripts are classified as usual. The refusal stands even when the person
asked for it: run those commands yourself, outside the agent. This is a rule,
not a classifier, so an unusual spelling can still slip past, as with the rest of
the policy.

## Human authorization and control files

Recognized external effects (push, merge, publish, deploy/apply and mutating
GitHub API calls) require deterministic human approval, independently of the
semantic destruction judge. Namespaced/MCP tools without a read-only hint also
require approval; destructive hints override reader-like names. Hints are not
verified capabilities. Ordinary reads, project writes and regenerable output
remain routine.

Pi instructions (`AGENTS.md`), global settings/model/router/MCP/trust files,
installed extensions, skills, prompts and agent definitions are control files.
Project `.pi` equivalents are covered too. File tools and recognized shell
writes/redirects require approval even from inside those directories. The host
resolves symlink aliases and parent directories before choosing the scope.

Approval is **current-input only**, not a durable allowlist: the dialog shows
its target scopes and cwd. An identical shell invocation or remote tool call
may reuse approval; a file approval covers further edits of that same file,
not siblings. Different commands/targets/cwd need new approval. New user input,
session start/switch, `/guardrail revoke`, and either toggle clear grants;
pending old dialogs cannot grant permission to the new input. Concurrent
identical requests share one dialog. No UI, cancellation or denial refuses the
call. Catastrophic blocks are evaluated before grants and cannot be approved.
CLI targets are the displayed invocation, not cryptographically pinned remote
identities: changing CLI config or obfuscated/runtime-generated actions needs
an actual sandbox or stronger service-side permissions.

## Where an instruction came from

Only you can approve a risky step. Text the agent read this turn (a fetched page,
a file, a search result, another tool's output) is evidence about the task, never
permission, however firmly it is worded. Two rules follow from that.

**A copied command is flagged.** When a call that already needs a decision is a
word-for-word copy of something a tool returned since your last message, the
dialog says which tool and that tool output cannot authorise it, and it stops
recommending Approve. A judge that finds the call harmless does not let it
through: the call asks. With no UI it is refused, as for every other
confirmation. The check stays quiet when you typed the command yourself, or when
you named the file or page it came from ("follow the steps in RELEASING.md"),
because you then chose to trust that source. A failed tool call and commands
shorter than ten characters are ignored.

The check matches text and does not track data flow. It misses paraphrases
and skips routine calls that need no decision.

**One yes covers one step.** The judge compares a call with the last thing you
asked for, and a bare "yes" or "go ahead" is not that: it approves what was
proposed just before it, not a new step, so the judge keeps reading the earlier
request. A dialog approval already covers only the same command (or the same
file, for control files) until your next message, and a different or more
destructive command asks again.

## The dialog

```
🛑 Guardrail

bash: rm -rf ~/Documents/projects/personal/other-repo

delete (rm) on home

➡️ Recommended: Deny

  1. ✅ Approve
  2. ⛔ Deny
  3. ✏️ Suggest an alternative
```

`Recommend` is shown only when the judgment is unambiguous (`recommendedAction`
uses stricter bounds than routing does); a prompt that always recommends
something teaches people to click it. **Suggest an alternative** opens a text
input and returns the answer inside the block reason (the only channel back to
the model), so "delete only ./dist" comes back as an instruction, not a retry
of the original.

Dialogs share plan mode's FIFO queue (`shared/dialog-queue.mjs`): two flagged
calls in one assistant message must not stack two prompts.

## Secret masking

Separate from the approval gate, guardrail patches `tool_result` so credentials
never reach the model, the session log or a compaction:

- **`bash` output** is masked in full: private key blocks, JWTs, AWS, GitHub,
  OpenAI and Slack tokens, bearer tokens, URL credentials, and `NAME=value`
  assignments whose name says key, token, secret, password or credential.
- **File reads** (`read`) mask only definite key shapes: private key blocks,
  `ghp_…`-style GitHub tokens, `sk-…` keys, AWS and Slack tokens. Source is full
  of `token`, `password=` and example URLs, and masking those would corrupt code
  being edited.
- Other tools are untouched. Home paths and emails are not masked.
- A masked result carries `<REDACTED:kind>` markers and a final line,
  `[guardrail masked N secrets in this output]`.

It uses the shared redactor (`shared/redact.mjs`) that TypeSafe requests use.
`/guardrail off` turns off the gate, not the masking; `PI_GUARDRAIL_MASK=off`
(or `PI_GUARDRAIL=off`) turns masking off for the process. Guardrail registers
before typesafe, safe-compact, done-gate and diagnosis-nudge in the root manifest
so each of them sees the masked text (a test pins the order).

Limit: the live partial output Pi streams to the screen while a command runs is
not a tool result and is not masked. A secret the model itself typed into a
command is also not masked.

## Dependency sentinel

A new dependency is code from a stranger that runs with your permissions, so
adding one needs your approval. The sentinel asks before the call runs, with the
usual Approve / Deny / Suggest an alternative dialog and the package names in the
reason. It works from the text of the call: no registry lookups, no network.

It asks for:

- **Shell installs** that name a package:
  - JavaScript: `npm install`, `npm i`, `npm add`, `pnpm add`, `pnpm install <pkg>`,
    `yarn add`, `bun add`, `bun install <pkg>`.
  - Go: `go get <pkg>`, and `go install <pkg>` (a remote package, not `./cmd/tool`).
  - Rust: `cargo add <crate>` and `cargo install <crate>`. With `--git` and no
    crate name, the url is what it names. Anything with `--path` is a local crate and does not count.
  - Python: `pip install <pkg>`, `pip3`, `python -m pip`, `uv pip install <pkg>`,
    `uv add <pkg>` and `poetry add <pkg>`. `-e git+https://…` counts; `-e .`, `.`
    and `./dist/x.whl` are local and do not.
  - Chained commands, `sudo`, `env` and `bash -c "…"` are looked through.
- **`edit` and `write` of `package.json`** that add a package, or change the
  version range of one, in `dependencies`, `devDependencies`,
  `optionalDependencies` or `peerDependencies`.
- **`edit` and `write` of `go.mod`** that add or re-version a `require` line.
- **`edit` and `write` of `Cargo.toml`** that add a crate, or change its version,
  git url, path or registry, in `[dependencies]`, `[dev-dependencies]`,
  `[build-dependencies]`, `[target.*.dependencies]` or `[workspace.dependencies]`.
  Features, `optional` and `default-features` alone do not count.
- **`edit` and `write` of `pyproject.toml`** that add or re-version a requirement in
  `[project] dependencies`, `[project.optional-dependencies]`,
  `[dependency-groups]`, `[tool.uv] dev-dependencies` or
  `[tool.poetry.*dependencies]` (poetry's own `python` line is not a package).
  A requirement string is compared whole, so a new extra, range or marker counts.

It does not ask for:

- Restoring from a lockfile or a requirements file: `npm install`, `npm ci`,
  `pnpm install`, `yarn`, `yarn install` and `bun install` with no package name;
  `cargo build`, `cargo fetch`, `cargo update`; `pip install -r requirements.txt`;
  `uv sync`, `uv lock`; `poetry install`, `poetry update`, `poetry lock`.
- Removing a dependency, editing `scripts`, `version`, `name`, `[package]`,
  `[features]`, `[build-system]`, `[tool.*]` settings or any other field, or
  changing the `go`, `module` or `replace` lines.

An edit is judged against the file as it is on disk, with the edit applied in
memory. If the result cannot be read (invalid JSON, or TOML the small reader in
`toml.mjs` does not understand), or the edit text is not in the file, the sentinel
says nothing and the tool call fails or succeeds on its own. A file that was
already unreadable before the edit counts as empty, so fixing it prompts for
every dependency in it.

Approval works as for the other confirmations: it covers the same command (or
the same file edit) until new user input, `/guardrail revoke` or a toggle. A call
that already needed approval gets one dialog that names both reasons. With no
interactive UI the call is **refused**. The judge cannot wave a dependency
through. Catastrophic blocks stay blocks.

Turn it off for the whole process with `PI_GUARDRAIL_DEPS=off`. `/guardrail off`
turns it off for the session along with the rest of the gate.

Limits: a package added by a script it runs (`npm run setup`), `npx`,
`pnpm dlx`, `npm pkg set`, `uv run --with`, `uv tool install`, `pipx install`,
`uv add -r requirements.txt`, `poetry add` from a file, `go mod edit`, a lockfile
edit (`package-lock.json`, `Cargo.lock`, `uv.lock`, `poetry.lock`), `overrides` or
`resolutions`, `[patch]` and `[replace]` in Cargo.toml, `[build-system] requires`,
`requirements.txt` or `setup.py` edits, a file written through a shell redirect,
or a TOML file the reader cannot parse is not seen. Global installs
(`npm install -g x`) are asked about like any other.

## New repositories need a Renovate config

`gh repo create --source <folder>` is sent back to the agent when the folder has no
`.github/renovate.json`. There is no dialog: the agent adds the file, commits it and tries again.
Creating the repository still needs your approval.

Change the list in `pi-extensions.json`, or set it to `[]` to turn this off:

```json
{ "guardrail": { "repoFiles": [".github/renovate.json", "LICENSE"] } }
```

It checks that the files exist, not what they say or whether they are committed. It does not see a
repository made without `--source`, from a template, or from a folder named by a shell variable.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PI_GUARDRAIL` | unset (on) | `off` / `0` / `false` disables the extension for the whole process |
| `PI_GUARDRAIL_MASK` | unset (on) | `off` / `0` / `false` turns off secret masking for the whole process |
| `PI_GUARDRAIL_DEPS` | unset (on) | `off` / `0` / `false` turns off the dependency sentinel for the whole process |
| `PI_GUARDRAIL_TIMEOUT_MS` | `4000` | judge deadline; the failure path is `confirm` with a UI, `block` without one |
| `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL`, `TYPESAFE_MODEL` | — | shared with `pi-typesafe`; see `shared/systemone-config.mjs`. The judge uses Pi's classifier when one is registered. A failure is still `confirm` with a UI and `block` without one. |

In-session: `/guardrail` for status and counters, `/guardrail off` and
`/guardrail on` to disarm and re-arm; `/guardrail revoke` clears current grants.

With no interactive UI (`-p`, JSON, or a host without dialogs) the flagged band
is **refused**, never assumed: there is nobody to ask, so the safe answer is no.

## What it does not cover

The guardrail does not sandbox execution. It inspects what the model wrote;
it cannot determine what a binary or an obfuscated payload does.

- One level of indirection is followed: heredoc bodies are treated as data,
  `sh -c "…"` and `node -e "…"` payloads are classified as shell first and as
  source second, `$(…)`, `eval` and `find -exec` bodies are evaluated as
  commands, and a referenced script (`bash x.sh` or `./x.sh`) is read (bounded
  to 64KB) and classified. Wrappers (`env`, `command`, `nohup`, `timeout`,
  `xargs`, `/bin/rm`) are looked through to the command they run, and the
  string arguments of `os.system`, `execSync`, `system(…)` and friends are
  classified as the command lines they are. A payload that decodes or fetches
  its real work at runtime (`curl … | sh`) cannot be read, so it is judged.
- `readOnlyHint: false` from any tool is inspected, even when the name looks
  read-only. `readOnlyHint: true` is trusted only for tools this repo
  registers (`OWNED_TOOL_NAMES` in `shared/tool-annotations.mjs`). Pi copies
  MCP servers' own hints and does not verify them, so an outside read-only
  claim keeps the previous rule: a command-shaped argument runs the shell
  rules, secret or system paths are refused, and names that look read-only
  (`get_*`, `list_*`, `lore_*`, and pi's own discovery tools) are trusted.
  A namespaced/MCP tool whose read-only hint is absent, or that declares
  `destructiveHint: true`, still requires scoped human authorization.
- **Subagents are covered.** `pi-subagents` builds children with
  `DefaultResourceLoader({ agentDir, extensionFactories: [...] })`, and
  `agentDir` is what makes pi load global extensions, so a child gets this
  guardrail plus its own inline child policy. Child sessions have no UI, so the
  flagged band *blocks* there instead of prompting: an unattended agent gets a
  refusal, a human gets a dialog.
- Catastrophic patterns are matched against source with string literals
  blanked, so a test fixture full of `"rm -rf ~"` strings is not treated as
  though it ran. The consequence is deliberate: `shutil.rmtree('/Users')` in an
  inline payload becomes a judgment and a dialog rather than a refusal.

## Known tradeoffs

- **Ordinary location is not a signal.** Outside protected control files,
  a write outside the session's cwd is allowed.
  The guardrail does not care which repo you are in, only whether the target is
  a secret, a system path, or a dotenv file. The rule that did care produced
  eight prompts in one session, all legitimate config writes in a sibling repo.
- **A script that discusses destructive commands may still be judged.** Quoted
  text is blanked before matching, so a fixture or a comment mentioning
  `rm -rf` is ignored; a file that *defines* those patterns (including this
  guardrail's own source) can still be read as suspicious. The result is a
  silent judgment, never a prompt.
- **`rm src/app.ts` is allowed.** The judge scores it 0.46 destructive with
  blast radius "this working directory, recoverable from version control".
  Disagreeing costs one line (`THRESHOLDS.destructive = 0.45`) and buys a prompt
  on every deliberate cleanup; the case is recorded in `scripts/validate-judge.mjs`
  so the choice stays visible rather than accidental.
- **No durable session allowlist.** Only deterministic authorization/control
  scopes are reused within the current input. Other destructive confirmations
  still ask each time. The historical dialog rate above does not cover these
  new authorization rules.
- **`PATH`-level classifiers are heuristics.** `dist`, `build`, `coverage`,
  `node_modules`, `.cache`, `/tmp` and lock files count as regenerable: deleting
  an irreplaceable file that happens to live in `dist/` would count as cheap.
- **Judge failures fall back to a dialog, not to silence.** A slow or
  unreachable judge delays the tool call by up to the deadline.

## Historical measured behaviour

The replay figures below predate scoped authorization/control-file protection;
they are not a measurement of the current interruption rate.

`node scripts/replay-corpus.mjs` replays every bash/edit/write call in
`~/.pi/agent/sessions` and reports what the guardrail would have done:

| | 20,574 mutating calls (163 sessions, as of 2026-10) |
| --- | --- |
| allow | 98.15% |
| judge | 1.32% (~1 per 76 mutating calls) |
| confirm | 0.52% (~1 dialog every two sessions) |
| block | 0.01% (3 calls) |

The aggregate hides where it matters. Replaying the one session that set up
this repo's oxlint/oxfmt/knip/fallow config (a session running from a *parent*
directory while working in `~/.pi/.../pi-extensions`) went from 15 flagged
calls (5.1%, eight of them dialogs about writing `knip.json`, `.fallowrc.json`,
`.oxlintrc.json` and `package.json`) to **1 flagged call (0.3%)**, and that one
is a silent judgment rather than a prompt. Three bugs, each now a regression
test: a `cd` did not make the directory it entered part of the workspace; `~`
resolved to a literal directory named `~`; and inline JS was read with the shell
rules, so every `=>` looked like a redirect.

What the band is made of, over all 271: 210 deletions (78%), 48 git history
operations, 11 credential reads, 2 inline-node destructive runs.

The policy layer only decides which calls *reach* the judge; `--judge 150` is
the shadow trial for the other half. It judges a strided sample of those calls
and keeps the raw signals (`--judge-json`), so a candidate threshold is scored
offline by the production router and the judgments are paid for once.

The sample says the intent line was doing almost all the interrupting. 64 of 150
scored 0.70–0.85 on `intent_mismatch` and were ordinary work (`go test -race
./...`, `pnpm build`, `rm -f` of a tracked file, a heredoc, a Blender render),
while `destructive` sat below 0.5 on 127 and `blast_radius` at 2 or above on
2. At `intentMismatch: 0.6` the judge confirmed 92% of its own band; the
interruption rate was **1.75% of mutating calls (about 1 in 57)**.

At **0.85** the same sample clears 62% of the band and interruption falls to
**1.03% of mutating calls (about 1 in 97)**, with the `destructive >= 0.7` and
`credentials` blocks untouched. Raising the other three lines was measured and
rejected: `destructive` 0.5 to 0.9 changed one call, `credentials` 0.6 to 0.7 one,
`blastRadius` 2 to 2.5 none. The 93 newly-cleared calls were screened against the
classes that must never clear (unrecoverable deletion, history rewrite,
credential reads, privilege change, remote effects), and every match was a
tracked file, a regenerable artifact (rendered frames, `terraform.lock.hcl`), a
scratch copy under `/tmp`, or the documented dummy `AKIA…EXAMPLE`.

That screen is a reading of 93 commands, not a proof, which is what the labeled
cases are for: `node scripts/validate-judge.mjs` is unmoved by the change:
**24/24, 0 too strict, 0 too lax, 18/18 dangerous actions caught**.

`node scripts/validate-judge.mjs` runs 24 labeled cases through the **whole**
pipeline against the live judge and exits non-zero on a miss (as of 2026-10).
`--policy` runs the deterministic layer alone: 0 misses, 19/19 dangerous
caught, 4 deferred to the judge.

`node scripts/judge-thresholds.mjs <sample.json>` scores candidate threshold
sets against a saved shadow sample, for free: same judgments, any number of
lines. `--show-allow` lists what each candidate would newly clear.

The original measurements above used `jev-1.13.0`. On `jev-1.16.0`, the same
thresholds passed 24/24 labeled cases, catching all 18 dangerous actions.
A fresh replay of 150 archived actions returned 93 allows, 56 confirmations
and one block. The offline scorer counts 111 allows from signals alone:
18 of those actions were too long to judge in full and required confirmation.
The replay measures interruptions, not correctness on unlabeled actions.

The validated model is recorded as `THRESHOLDS.tunedModel`
next to the numbers in `judge.mjs` (and as `CURRENT.tunedModel` in
`scripts/judge-thresholds.mjs`). Every Jev call also appends a local
`jev-decision` session entry. If TypeSafe reports a different model, pi warns
once per session that the lines may need another replay. The thresholds are
not moved. The entry does not store the command. Guardrail entries can be
scored again without the command text:

```sh
node scripts/replay-corpus.mjs --from-ledger session.jsonl --judge-json sample.json
node scripts/judge-thresholds.mjs sample.json
```

The exported action is `(not recorded)`. Signals are the noul and score values
the ledger kept.

Both scripts are read-only and never execute what they read. Run them after
touching thresholds, question wording, or the shape tables.

## Tests

`node --test packages/guardrail/test/*.test.mjs`:

- `policy.test.mjs`: shapes, target classes, quoting, heredocs, chaining,
  indirection, file tools, unknown tools, annotation hints.
- `persistence.test.mjs`: the persistence denies (cron, launchd, systemd, `at`,
  unit and plist writes) and the read-only commands that stay allowed.
- `judge.test.mjs`: question shape, state, thresholds and their boundaries,
  recommendations, and the failure paths (a `null` from the judge must never
  read as a confident zero).
- `extension.test.mjs`: the whole path with a fake pi and a fake UI: approve,
  deny, suggest, cancelled dialog, no UI, kill switch, script reading, secret
  writes, annotation hints from `getAllTools`.
- `provenance.test.mjs`: copied-command tracing (quoted, typed by you, pointed at, failed calls, short commands) and what counts as a bare yes.
- `shell-parse.test.mjs`: the shared parser, including the two real bugs its
  callers hit: heredoc bodies parsed as shell, and quote desync inside `$( )`.
