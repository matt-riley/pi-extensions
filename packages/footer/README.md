# pi-footer

Keep the basics in view: **project · branch · work state**, with model, thinking
level and context usage when there is room. It uses your current pi theme and
needs no special font.

The states are `ready`, `planning` (read-only mode), and `working`.
**Ready means idle, not verified.** A backed-up prompt shows as `draft saved`,
and active transient extension statuses (such as `until`, `climb`, `jobs`,
`subagents`, `prompt-coach`, or `safe-compact`) appear concisely alongside the
work state. On large-context models (`> 300k` tokens), the context percentage
also shows `safe-compact`'s 300k capped percentage (`raw% (cap% cap)`) so
auto-compaction thresholds stay visible.

## Usage

Install it with the [collection](../../README.md#install), then use:

| Command | What it shows |
| --- | --- |
| `/footer` | Toggle between this footer and pi's built-in one. |
| `/footer details` | Token totals, cost and extension statuses. `/session` is still available. |
| `/usage` | Requests, tokens, reported costs and tool failures grouped by provider/model. |
| `/usage --json` | The same usage report as JSON. |

Accounting stays out of the statusline until you ask for it. Narrow terminals
keep the workspace and work state before model details.

## What the usage report counts

`/usage` reads the active session branch, including retained pre-compaction
entries. It counts assistant requests, fresh input, output, cache reads/writes,
reported cost, and outer-session tool failures or pending calls.

Other branches, child-session usage, hidden nested calls and latency are not
included. Missing or invalid costs stay unknown. Zero-cost records are counted
separately; they do not prove usage was free. Partial token totals show how many
fields are missing or invalid.

In interactive TUI sessions, reports are saved as non-context custom entries and
rendered in the transcript without entering subsequent model context; RPC and
non-UI modes still emit a `usage-report` message for automation. The commands do
not start an agent turn or send telemetry. Cost uses configured model pricing,
not a billing-service quote.

## Layout and updates

The footer measures terminal columns with the host's `visibleWidth` and
`truncateToWidth`, including wide and combining characters. Names cannot inject
terminal control sequences.

It refreshes on session, branch, model, thinking, tool and agent lifecycle events.
Planning status comes from the plan-mode extension. Nothing polls Git or calls a
model.

The layout lives in `workspace.mjs` so `/reload` can upgrade from the older footer
without reusing cached helper exports. Later edits to an already-loaded helper
may still need a pi restart.

## Model-visible meter (off by default)

Set `PI_FOOTER_METER=1` (or `true`, `on`, `yes`) before starting pi, and the model
sees one plain-text line at the very end of each request:

```text
[meter] context 12.3k / 200.0k tokens (6%) | total in 45.0k (cached 30.0k) out 2.1k | $0.042 | 3.3 min elapsed
```

This borrows the status line from the Freehand harness
([arXiv 2612.02442](https://arxiv.org/abs/2612.02442)): it tells the model where
it stands on context, tokens, cost and time, and never tells it what to do.

- **Context** is pi's own context estimate (`ctx.getContextUsage()`), with its
  share of the model's window.
- **Total in** adds pi's fresh input, cache reads and cache writes for the active
  branch, the same figures `/usage` reports. **Cached** is the cache-read part.
  **Out** is output tokens.
- **Cost** is the reported cost for the active branch. A trailing `+` means some
  requests had no usable cost, so the figure is a lower bound.
- **Elapsed** is the time since the session was created.

Any figure pi cannot supply reads `unknown`.

### How it reaches the model

The line is added on pi's `context_with_system` hook. Pi runs that hook on a
copy of the transcript just before each model call, after every assistant step
and tool round, and never saves the result. So:

- Only the latest line is present. Nothing piles up in the session, and a meter
  line an earlier handler left at the end is replaced.
- The line is a separate user-role message after the last stored message, so
  every stored message before it is sent unchanged. It is not shown in the
  terminal.
- If reading usage fails, the request goes out unchanged.

Because the line changes every request, a provider that puts its cache
breakpoint on the last message (pi's Anthropic and Bedrock code does) writes
that entry at a block that is different, or gone, next time. Anthropic then
looks back up to 20 blocks for an entry an earlier request wrote, and earlier
requests wrote none before their own end. So the conversation part of the
prompt may be re-read uncached on those providers; automatic prefix caching
(as on OpenAI) reuses the unchanged prefix regardless. This is unmeasured: a
live on/off comparison would show it.

The line is also a new user-role message after the last message. After tool
results, that puts two user-side turns in a row. Anthropic and OpenAI accept
that; some Bedrock models require strictly alternating roles. Untested on
Bedrock.
