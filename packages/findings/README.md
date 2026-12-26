# pi-findings: an audit checklist that outlives the chat

An audit's findings usually live only in the conversation, so a restart or compaction loses track
of what is left. This keeps them in a checklist file, and sends the agent back while findings it
was working through are still open.

[Install the collection](../../README.md#install); no configuration is required. Ask for an audit
as usual. The word "audit" in your prompt tells the agent to save what it finds.

## What you see

- The footer shows how many findings are open.
- When the agent stops after working on the list, the open findings are listed.
- `/findings` lists them at any time. `/findings clear` sets the list aside under a dated name.

The list is `.pi/runs/findings.md`, in the folder where the session runs. You can edit it: tick a
box, or add your own notes. Git ignores `.pi/runs/`, and removing a worktree removes its list.

```md
- [x] 1. Cache never expires (src/cache.js:3) — fixed: cache tests pass
- [ ] 2. Export nobody imports (src/old.js:9)
```

## When the agent is sent back

- **After an audit that only reports:** never. The findings stay open for you to decide on.
- **After it closes a finding and others are open:** it is told to carry on with the ones you
  asked for. Closing another earns another reminder, so the reminders end when the progress does.
- **After it edits files without closing any:** once, to record what it dealt with.

It may stop when the rest are outside your request or need your decision, and it is told to name
them. Plan mode, `/until` and `/climb` turn the reminders off while they run.

## `audit_findings` (deferred tool)

| Field | What goes in it |
| --- | --- |
| `add` | New findings, one line each: the problem and where it is |
| `update` | A finding's `id`, its `status`, and a `note` |

`status` is `fixed`, `skipped` (you decided against it), `rejected` (it was not a real problem) or
`open`. Closing a finding needs a note saying what shows it. Called with neither field, the tool
returns the whole list.

## Limits

- It tracks the findings the agent saved. It cannot tell whether the audit missed something.
- The note is not checked. `done-gate` covers whether the tests ran.
- A finished list is set aside when a later session starts a new one. An unfinished one is added to.
