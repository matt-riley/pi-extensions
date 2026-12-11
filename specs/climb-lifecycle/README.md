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
  leave.
- What happens around it: the agent edits the working tree, the process
  crashes (the loop is gone and the plan stays as last written), and `/until`
  starts or stops.
- The in-memory loop exists only while running, as in `apply()`. Every other
  phase lives only in the plan file.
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

All three use `MaxAttempts = 3`, `MinAttempts = 2` (so a target met too early
is exercised), `IdleLimit = 3` (the real `IDLE_LIMIT`; a test checks it) and
three tree ids.

- `ClimbLifecycle.cfg`: every plan write lands. All properties. About 1,300
  distinct states, under a second.
- `ClimbLifecycleWriteFails.cfg`: any plan write may silently fail, as
  `savePlan` allows. Every property except `NoResurrection` and
  `RunAttemptsBounded`, which fail here (below). About 180,000 distinct
  states, a few seconds.
- `ClimbLifecycleSeededBug.cfg`: a negative check. `SeededBug = TRUE` makes
  the idle limit off by one, and TLC must report `IdleBounded` violated. If it
  ever passes, the model has stopped checking that property.

## Known counterexamples

When a plan write fails, the plan on disk is stale, and `/climb resume` trusts
it. TLC finds two consequences; both replay against the real `step()`.

- `NoResurrection`: start a run, `/climb stop` (its plan write fails, so the
  plan still says running), `/climb resume`: the stopped run continues.
- `RunAttemptsBounded`: with `max` 3, the plan writes for attempts 2 and 3
  fail, the run is capped, `/climb resume` continues from attempt 1 and a
  fourth attempt is measured.

`savePlan` warns once ("resume may be stale") and carries on by design, so
these are left as documented behaviour, not fixed here.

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
