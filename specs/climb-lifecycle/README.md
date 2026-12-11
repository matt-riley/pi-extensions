# ClimbLifecycle: the /climb run lifecycle in TLA+

`ClimbLifecycle.tla` models `step(state, event)` in
[`packages/until/lifecycle.mjs`](../../packages/until/lifecycle.mjs) as
`climb-run.mjs` drives it. TLC, TLA+'s model checker, walks every state the
model can reach and checks the properties below in all of them.

## What is modelled

- One action per event `step()` handles: `Start`, `Settled`, `Measured`,
  `Pause`, `Stop`, `SessionReset`, `Compacted`, `Resume`. Their guards copy
  the code: `Resume` refuses while a loop runs, while `/until` runs, for a
  plan that is not running, paused or halted, and on a tree the run did not
  leave. The plan it reads is the unsaved one when a save failed (see
  "Failed plan saves").
- What happens around it: the agent edits the working tree, the process
  crashes (the loop and any unsaved plan are gone, the plan file stays as last
  written; `CanCrash` switches this off). It can also happen after the loop has
  ended, while an unsaved plan is still held, and `/until` starts or stops.
- The in-memory loop exists only while running, as in `apply()`. Every other
  phase lives in the plan file.
- Abstractions: the metric is a free choice (keep or reject, target reached or
  not); trees are three names; counters kept only for the log (`kept`,
  `best`) are left out. A settle and the measurement it asks for are one step;
  what `/climb pause` or `stop` can do during the awaits between them is a
  separate model (the handler interleaving), not this one.
- `Measured` and `Compacted` change no modelled state outside a settle, so
  they are stutter steps here; they exist so every event has an action.

## Properties

| Name | Kind | Meaning |
| --- | --- | --- |
| `TypeOK` | invariant | every variable stays in its type |
| `AttemptsBounded` | invariant | a running loop is under its cap; no plan records more than the cap |
| `RunAttemptsBounded` | invariant | one run, across pauses and resumes, never measures more than the cap |
| `IdleBounded` | invariant | the idle counter stays under `IDLE_LIMIT` while running |
| `PlanMatchesLoop` | invariant | a running loop's plan says running, unless a write failed |
| `NoResurrection` | invariant | only a running, paused or halted run is ever continued |
| `NoTwoLoops` | invariant | `/climb` and `/until` never run together |
| `Terminates` | liveness | a running loop always stops running, given the agent keeps settling (`WF_vars(Settled)`) |

## Configs and bounds

All four use `MaxAttempts = 3`, `MinAttempts = 2` (so a target met too early
is exercised), `IdleLimit = 3` (the real `IDLE_LIMIT`; a test checks it) and
three tree ids.

- `ClimbLifecycle.cfg`: every plan write lands, the process can crash. All
  properties. About 1,300 distinct states, under a second.
- `ClimbLifecycleWriteFails.cfg`: any plan write may silently fail, as
  `savePlan` allows, and the process stays up. All properties, including
  `NoResurrection` and `RunAttemptsBounded`. About 200,000 distinct states, a
  few seconds.
- `ClimbLifecycleWriteFailsCrash.cfg`: plan writes may fail and the process may
  die. Every property except `NoResurrection` and `RunAttemptsBounded`, which
  fail here (see "Known limit").
- `ClimbLifecycleSeededBug.cfg`: a negative check. `SeededBug = TRUE` makes
  the idle limit off by one, and TLC must report `IdleBounded` violated. If it
  ever passes, the model has stopped checking that property.

## Failed plan saves

`savePlan` swallows a failed write (it warns once), so the plan on disk can be
older than the run. `climb-run.mjs` keeps the newest plan whose save failed in
memory (`unsaved`) and `/climb resume` and the idle status read that instead of
the stale file, until a later save lands. So a stopped or capped run stays
ended, and a resume continues from the true attempt count, whatever the file
says. The model has this as `pending` and `Known`.

## Known limit

The unsaved plan lives in the process. If the save failed and the process then
dies (or the extension is reloaded), the new process has only the stale file, and
`/climb resume` can continue a stopped or capped run from it. `Crash` can fire
while a loop runs, and also while no loop runs but an unsaved plan is held, so a
reload after a failed stop or cap is modelled.

In `ClimbLifecycleWriteFailsCrash.cfg`, with the two properties switched on, TLC
finds both broken:

- `NoResurrection`, 5 states: Start, Stop whose plan save fails, Crash, Resume.
  The stopped run continues.
- `RunAttemptsBounded`, 12 states: attempts measured with failing saves until
  the run is capped, Crash, Resume from the stale plan, then a fourth attempt.

Closing this needs a second durable record that cannot fail the same way; the
plan file is the only one today.

## Running it

```sh
npm run tlc
```

`scripts/tlc.sh` needs Java 11 or later on `PATH` (`mise exec java@temurin-21
-- npm run tlc` works without installing it globally). It downloads
tla2tools.jar 1.7.4 into `.cache/tla2tools/`, checks its sha256, and runs TLC
on every `.cfg` under `specs/`. CI runs the same script in the
`model-check` job. `packages/until/test/lifecycle-spec.test.mjs` (part of
`npm test`) fails when the spec's events, phases or resumable phases stop
matching `lifecycle.mjs`.
