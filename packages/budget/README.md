# pi-budget

Proactive opt-in turn, token, and cost guardrails for pi.

`pi-budget` is **off by default**: until you set a cap via environment variables
or `/budget`, it adds no prompts and no status indicator.

## Install

Install it with the [pi-extensions collection](../../README.md#install).
There is no separate setup.

## Configuration

Set soft per-run caps via environment variables:

| Variable | Meaning |
| --- | --- |
| `PI_BUDGET_MAX_TURNS` | Maximum turns per user input run (positive integer). |
| `PI_BUDGET_MAX_TOKENS` | Maximum total tokens per user input run (positive integer). |
| `PI_BUDGET_MAX_COST` | Maximum estimated USD cost per user input run (positive number). |

## Commands

| Command | Effect |
| --- | --- |
| `/budget` or `/budget status` | Show active caps plus current-run and session usage. |
| `/budget --max-turns N` | Set (or pass `off`/`none` to clear) the per-run turn cap. |
| `/budget --max-cost USD` | Set (or pass `off`/`none` to clear) the per-run USD cost cap. |
| `/budget --max-tokens N` | Set (or pass `off`/`none` to clear) the per-run token cap. |
| `/budget off` | Disable all budget caps for this session. |
| `/budget reset` | Reset the current run's counters, bumps, and bypass state. |

Flags can be combined in a single command, for example:

```text
/budget --max-turns 12 --max-cost 1.50 --max-tokens 200000
```

## How it works

- Run counters (turns, tokens, cost) reset on each user `input` and on
  `session_start`.
- Usage is tracked safely from `message_end`, `turn_end`, and active session
  branch entries without double-counting.
- Whenever any cap is active, a `budget` status indicator shows current run
  usage against the active caps.
- When a cap is reached, the next `tool_call` pauses behind a serialized
  interactive dialog (`shared/dialog-queue.mjs`) offering:
  - `Continue (+50% cap)` — raises the exceeded cap by 50% for the current run.
  - `Continue (disable cap for this run)` — bypasses budget checks until the next user input.
  - `Stop here` — blocks the tool call with a clear budget-exceeded reason.
- In non-UI mode, exceeding a cap blocks the tool call immediately with a clear
  reason.
