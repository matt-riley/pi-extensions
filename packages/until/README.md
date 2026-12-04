# pi-until: keep going until the predicate passes

Set a shell command as the completion check. If it exits nonzero when the
agent tries to stop, the agent gets its output and continues. The loop ends
when the command exits 0, the check limit is reached, an error occurs, or you
cancel it.

```
/until [--max N] <command> [-- task]
/until stop
/until            # status
```

For example, keep working on a test failure, or wait for a PR's checks:

```
/until npm test -- fix the flaky date test
/until --max 5 gh pr checks 42
```

## Behaviour

- Starting a loop sends a kickoff message (the task, or "make `<command>` exit 0")
  and runs the agent.
- Every time the run is about to settle, the command runs via `sh -c` in the
  session's cwd (10 minute timeout).
  - exit 0: the loop ends, with a notification.
  - non-zero: the last 40 lines of output go back to the agent as a message,
    with the rule: *a plateau is not a stop; never relax the predicate*. The
    agent continues.
  - after `--max` checks (default 20) it gives up and says so.
- An aborted (Esc) or errored run ends the loop instead of fighting you.
- One TSV row per check (`ts, iteration, exit, summary`) is appended to
  `.pi/runs/until-<timestamp>.tsv` in the cwd, so a run you walked away from
  leaves a trail.

The first ` -- ` separates the command from the task, so a command that itself
needs `--` (e.g. `npm test -- --grep x`) belongs in a script or `sh -c '…'`.

The command is yours, typed at the prompt. The model never supplies it.

## /climb: a metric loop

`/until` asks "is it green". `/climb` asks "is the number better", one change
per measurement.

```
/climb [--max N] [--min N] [--runs N] [--higher|--lower] --target <number> --gate "<cmd>" <metric-cmd> [-- task]
/climb pause
/climb resume
/climb stop
/climb            # status
```

```
/climb --target 25 --gate "npm test" node bench/parse.mjs -- make parsing faster
```

- `<metric-cmd>` prints one JSON line, the counter contract `measure_command`
  uses: `{"value": 41.2, "completed": 100, "cached": 0}`. Zero or cached work,
  a missing value, or a non-zero exit is not a sample.
- `--gate` is the regression check and must exit 0 (`npm test`).
- `--runs` (3 to 10, default 3) samples per measurement; `--lower` (default) or
  `--higher` says which way is better; `--max` (default 20) caps attempts;
  `--min` (default 1) is the attempt floor before a met target ends the run.

Behaviour:

- **Baseline first.** Starting the loop runs the gate and the metric on the
  untouched tree. A red gate or a failed measurement starts nothing; a baseline
  that already meets the target ends at once.
- **One attempt per settle.** Each time the run is about to settle, the gate
  runs, then the metric `--runs` times. The attempt is kept only when the gate
  passes and its whole range clears the best accepted range (for `--lower`, its
  maximum is below the best minimum). Otherwise it is rejected.
- **The agent reverts; the loop checks.** On a rejection the agent is told to
  revert in full and stop. The next settle compares the tree's content with the
  last accepted state and counts no attempt until they match. The comparison is
  a git tree id built in a throwaway index from every non-ignored file, so it
  does not change when the agent commits an accepted state, and it never
  touches your index, refs or files.
- **Never commits.** A kept attempt is reported with its tree id; committing is
  left to the agent under whatever you authorised.
- A settle with nothing changed, or a revert that does not match, counts no
  attempt; three in a row end the loop. An aborted or errored run ends it too.
- One TSV row per attempt and per revert check (`ts, iteration, hypothesis,
  before, after, range, gate, verdict`) is appended to
  `.pi/runs/climb-<timestamp>.tsv`. The hypothesis is the agent's
  `Hypothesis:` line, or the first line of its last message.

Both commands are yours; the model never supplies them. `/climb` and `/until`
do not run at the same time.

### Run plan, pause and resume

Starting a loop also writes `.pi/runs/climb-<timestamp>.plan.json`, next to the
TSV log, and rewrites it after every settle. The TSV records what happened; the
plan is the state a run needs to be picked up again:

```json
{
  "version": 1,
  "status": "running",
  "args": { "metric": "node bench/parse.mjs", "gate": "npm test", "target": 25,
            "direction": "lower", "max": 20, "min": 1, "runs": 3, "task": "make parsing faster" },
  "baseline": { "median": 41, "min": 40, "max": 42 },
  "best": { "median": 31, "min": 30, "max": 32 },
  "iteration": 3, "kept": 1, "awaitingRevert": false,
  "acceptedTree": "<git tree id>", "treeId": "<git tree id>",
  "logPath": ".../climb-<timestamp>.tsv", "startedAt": "...", "updatedAt": "..."
}
```

`acceptedTree` is the last accepted state; `treeId` is the working tree at the
last settle (or at `/climb pause`). `status` is one of `running`, `paused`,
`halted` (an aborted or errored run, or three idle settles), `done`, `capped`
or `stopped`.

- **`/climb pause`** stops the loop at once and marks the plan `paused`. A
  measurement already in flight is discarded and counts no attempt.
- **`/climb resume`** reads the newest plan in the session's cwd and continues
  from its saved attempt count and best, appending to the same TSV. It refuses
  when:
  - another loop is running (`/climb` or `/until`);
  - the plan is `done`, `capped` or `stopped`;
  - the working tree's id is neither the plan's `treeId` nor its
    `acceptedTree`, so something changed the tree since the run stopped.
- **Nothing restarts on its own.** The loop lives in memory. A new session
  (`/new`, a reload, resuming a pi session) parks a live loop as `paused`, and a
  crash leaves the plan `running`; a `running`, `paused` or `halted` plan is
  resumed only by an explicit `/climb resume`. This matches
  [pi-recover](../recover/README.md), which notes a cut-off turn and never
  continues it.
- If the last attempt was rejected and not reverted, resume asks for the revert
  first, and clears that request if the tree is already back at `acceptedTree`.
- Plain `/climb` also tells you when there is a run you could resume.

A plan that cannot be written (full disk, deleted directory) warns once and
does not stop the loop, like the TSV log.

### After a compaction

Compaction can fold the kickoff message away. While a loop is running, `/climb`
adds a short reminder to the next message it sends the agent: the attempt count,
best and target, and the paths of the plan file and the log to read before the
next change. It learns of a compaction two ways. pi's `session_compact` event
covers manual and native compactions. pi-safe-compact's turn-boundary
compaction appends its entry to the session and fires no such event, so before
each attempt `/climb` also looks for compaction entries on the session branch
(`ctx.sessionManager.getBranch()`) that it has not seen. Entries are tracked by
id, so a compaction both ways report is reminded once. Compactions already in
the session when a run starts or resumes are not reminded about. Nothing in
pi-safe-compact changes: packages do not import each other. If a compaction
lands mid-run, the reminder arrives at the next settle, not before.

`.pi/runs/` gets a `.gitignore` of `*` when either loop creates it, so the logs
and plans stay out of git and out of working-tree fingerprints.

## How

`agent_before_settle` is pi's final actionable boundary: a handler can append a
`custom_message` draft (the model reads it as a user message) and return
`continue: true` for one more request. The loop re-arms itself at every settle,
so no timers or watchers are involved.

Every transition of a `/climb` run is one pure function,
`step(state, event)` in `lifecycle.mjs`, returning the next state and a list of
effects (a log row, the plan file, a status line, a notification, a message to
the agent, a measurement to take). `climb-run.mjs` reads the tree, runs the
commands and carries the effects out. Phases: `running`, `paused`, `halted`,
`done`, `capped`, `stopped`. Events: `start`, `settled`, `measured`, `pause`,
`stop`, `resume`, `session_reset`, `compacted`.
