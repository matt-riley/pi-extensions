# pi-safe-compact

Shorten a long session while carrying forward the instructions, decisions and
open problems the agent still needs. TypeSafe's Jev model helps select and check
the handoff; if that fails, pi's native compaction is the fallback.

Use `/safe-compact-info` to inspect context usage, or `/safe-compact-plan` to
preview a handoff without applying it. Jev needs a `TYPESAFE_API_KEY`; without
one, compaction stays native. A preview still makes judgment requests when a key
is available.

Check what the handoff kept, especially in long sessions. See the retention
limits measured in [Does the handoff hold up?](#does-the-handoff-hold-up).
The design was inspired by
[self-compact-pi-agent](https://github.com/disler/self-compact-pi-agent).

## Surface

- Tools: `self_compact(note?)` (note carried verbatim), `view_context()`.
  `view_context()` and `/safe-compact-info` also show an estimate of what the prompt is made of: the
  size of each system-prompt section other extensions add (plan mode, router playbook, orchestrator
  brief) and of the active tool declarations. Estimates from the handoff's own token estimator, as of
  the last prompt, for sections added before this extension loads; sizes only, nothing is added to
  the model's context and no model request is made.
- Commands: `/safe-compact [note]`, `/safe-compact-plan` (dry run, shows the handoff),
  `/safe-compact-info`.
- Flags: `--compact-soft-at <pct>`, `--compact-at <pct>`, `--compact-cache-at <pct>`,
  `--compact-cache-for <minutes>` (see [Cache-aware hold](#cache-aware-hold)).
- Needs `TYPESAFE_API_KEY` (shared with `pi-typesafe`); without it, native compaction is used.
- `PI_SAFE_COMPACT_DIR`: where pre-compaction transcripts are written
  (default `~/.pi/agent/safe-compact`). Keep it out of your repositories.

## How it works

1. **Trigger (hybrid).** Below `--compact-soft-at` (default 50%) nothing happens. Between soft and
   `--compact-at` (default 70%, max 90%), Jev judges each turn boundary (mid-change? debugging?
   just finished?) and compaction runs at the first clean one. At the hard threshold, or when the
   agent calls `self_compact`, it runs regardless.
   Percentages are of the context window capped at 300K tokens, so a 1M-token model compacts where
   a 272K one does instead of re-sending a half-million-token prefix every turn.
   In the soft band a warm prompt cache also holds compaction off; see
   [Cache-aware hold](#cache-aware-hold).
2. **Commit at the boundary.** The handoff is appended as a compaction entry through pi's `turn_end`
   boundary, so the run is never aborted: a mid-task agent continues from the compacted context,
   and a finished turn stays finished. `ctx.compact()` (which aborts the current operation) is
   reserved for the manual `/safe-compact` command.
3. **Score.** A single user message sets the goal without a ranking request.
   Known user safety rules and successful file reads with a path need no segment judgment.
   A standalone read request also skips scoring when its own successful result supplies
   the pointer. Mixed messages, failed calls and unmatched requests still get scored.
   Jev still scores other messages (including pinned user messages, to catch lasting rules): load-bearing, user constraint, decision,
   unresolved problem, recoverable, plus a keep/point/excerpt/drop choice.
4. **Route.** Code applies hard rules: user constraints, safety rules (see [What the handoff says](#what-the-handoff-says)) and the session's first user message are
   always verbatim, and so are the newest 15 user messages (folded to one line each, at most 600
   characters: the newest asks are the instructions still in force), and uncertain or load-bearing content is never dropped outright. Open problems are kept verbatim when there is
   room. Tool output is excerpted unless it is an error, because it can be re-run or re-read.
5. **Select.** Jev picks decision sentences and the relevant line windows of large file reads.
   A single file window needs no ranking. Output is copied spans and `path:start-end` pointers, never generated prose.
   A codemode result counts as a read only for a matching direct `return await tools.read({...})`
   or `text(await tools.read({...}))` script, one complete successful nested read, and Pi's
   separate success header and single text output. Transforms, variables, extra output, spills,
   missing metadata and unrecognized formats stay ordinary tool output. The file list can still
   name files touched by those scripts; it does not attribute their output to any file.
   Pointers refer to the read at the time, not a saved revision of the file.
6. **Fit.** The handoff ends with a fixed line code writes, never the model: the verbatim
   pre-compaction transcript and how to search it, because a handoff is a note plus a way to check
   it. (Measured on cross-session capsules, one search of the transcript a capsule replaced was
   worth 20–33 points of recall, more than any wording of the note.) The handoff aims for 25% of
   what it replaces, at most 12K tokens. Over that, the
   least load-bearing entries are cut first: verbatim copies become excerpts, then plain context
   excerpts are dropped. Open problems are cut last; user constraints, the session's first user message, and the newest 15 user messages never, so those can carry a handoff past the target.
7. **Verify.** If a retained excerpt is the full source plus its speaker label,
   code verifies that copy without asking Jev. Jev checks that entries which restate their source (excerpts and decisions) are
   faithful, and that important segments are still represented. A gap re-includes that segment
   verbatim and the handoff is rebuilt, except tool output that can be re-read or re-run, which comes
   back as a pointer (`path:lines`, or the command with "re-run only if safe"); a verbatim copy is taken as-is. The check runs once.
   Repairs replace only flagged entries, without fitting the verified draft a second time.
   Together they may add 6K tokens, or 25% of what the handoff replaces when that is less. Over that they are shortened to 1,200 characters, then
   300: tool output first, then the agent's own text, open problems last, your messages never.
   Each shortened one ends in `[cut: N]`, and searching the saved transcript for N finds the
   message whole. The final 60% limit still applies. Forced copies are capped
   at 4,000 characters, so a detail in the middle of a longer source can still be missing.
   (Replaying 12 real compactions from Nov and Dec 2026 reusing saved Jev answers where the request was unchanged, this took the
   median handoff from 29K tokens to 17K and the largest from 46K to 21K. The shorter copies
   do lose detail: 79 of 329 still made their point alone, so the search matters. Whether agents
   follow it is unmeasured.)
8. **Commit or fall back.** On the boundary path a handoff that cannot be verified or would still
   be 60% of the summarized span is not committed. The next attempt waits until the context has
   grown another 10K tokens, so a rejection is not rebuilt at every turn; a rejection at the hard
   threshold runs pi's own compaction once the run settles, never mid-run. A history longer than one handoff can
   verify is summarized in capped chunks over successive boundaries, so long sessions still
   compact. The size check counts both the replaced messages and the previous summary; rejected
   handoffs report the specific reason (including size estimates) without relaxing verification.
   Inside `session_before_compact` (manual, threshold, overflow), a failure returns nothing
   so pi's native summary runs instead.

   Before the handoff that names it, the branch about to be replaced is snapshotted to
   `~/.pi/agent/safe-compact/<timestamp>.jsonl` (one JSON object per entry, oldest first;
   `PI_SAFE_COMPACT_DIR` overrides the directory, the newest 50 are kept). If the handoff is
   rejected, or pi's own compaction is what ships, the file is deleted again: the previous
   behaviour left transcript dumps inside the working tree, one `git add -A` from being
   committed, with nothing pointing at them.

Jev answers are memoized per session by their exact input, so a retry, or the next compaction over
an overlapping span, pays only for messages it has not judged yet.

## What the handoff says

The handoff is a fixed set of sections. Code writes the headings and the fixed lines; Jev only
chooses which spans go under them. Empty sections are left out.

| Section | What goes in it |
| --- | --- |
| Goal | The user message that best states the task. |
| Standing rules and constraints (verbatim) | User messages that state a lasting rule, word for word. |
| Recent user messages | The newest 15 user messages, folded to one line each. |
| Open problems (verbatim) | Failures the session never showed being fixed. |
| Key decisions | Sentences that record a choice or the reason for it. |
| Context carried forward | Short excerpts of what was done or found. |
| Pointers | Files and commands to re-read instead of remembering. |
| Earlier context | An excerpt of the previous handoff, without its rules. |
| Agent note | The note passed to `self_compact`, as written. |
| Resume | A fixed paragraph, below. |
| Full transcript | Where the replaced conversation is on disk. |

Four rules hold whatever Jev scored:

- **Safety rules stay whole.** A user message that pairs a prohibition or an ask-first condition
  with a risky action (force-push, delete, deploy, credentials, spending, sending on the user's
  behalf) goes under standing rules in full, up to 4,000 characters, and is never folded to a
  one-line recent message. A plain code check does this, so a low score cannot drop a rule.
- **Rules survive repeated compaction.** The rule bullets of the previous handoff move into the
  next one as written, up to 40 (the oldest go first past that). Without this, each excerpt of an
  excerpt wore the rules down.
- **Only the user speaks for the user.** Quoted lines from assistant messages, tool output and the
  agent note that open with `User:` or `Human:` are marked `(quoted by the agent)`. An approval
  the model wrote for itself cannot read as one the user gave. A line in that text that opens a
  section (`## ` at the start of a line) gets a backslash, so a note cannot write a
  `## Standing rules` heading of its own and have the next compaction carry its bullets as rules.
- **A compact is not the end of the task.** The Resume paragraph says the work is unfinished
  unless the newest user message says otherwise, and tells the agent not to report completion on
  the strength of the handoff.

The safety-rule check is a keyword test, so it can miss a rule phrased without those words. In a
prohibition or ask-first line, send, post, pay, token and bare "prod" count even without a specific
object, so "Never post to Slack" or "don't touch prod" is pinned. The noisy lookalikes stay out:
"post-process", "send me the long version", "payload", "more tokens", and "prod" as a verb. Jev's
own constraint score is still there for rules this check misses.

## Cache-aware hold

Compacting rewrites the start of the prompt, so the next request misses the prompt cache and
re-bills the whole prefix at the uncached rate. While the cache is warm that is a bad trade
below the hard threshold, so in the soft band safe-compact waits instead of compacting.

The cache counts as warm when the last assistant message was mostly served from it **and** it
finished less than 30 minutes ago:

- Ratio: `cacheRead / (input + cacheRead + cacheWrite)` from that message's `usage`. pi's `input`
  leaves out cached tokens, and pi's own cache stats sum the three fields the same way.
- Age: now minus the message `timestamp` (request start) plus its `durationMs` (so a long
  response is measured from when it ended).

| flag | default | meaning |
| --- | --- | --- |
| `--compact-cache-at <pct>` | 70 | Cache-read % that counts as mostly cached |
| `--compact-cache-for <minutes>` | 30 | How long after the last reply the cache still counts as warm |

The defaults: turns in a live session are bimodal (about 90% read, or about 0 right after a miss), so
70% separates the two without being fussy; 30 minutes is pi's own idle cache-warming limit, after
which the entry is presumed gone.

When it holds, it skips Jev's moment check (no judgment requests are spent), notifies once
(`safe-compact: holding off compacting, cache 90% read 1m ago`), and checks again at the next
turn. It stops holding as soon as the cache goes cold or old, and never past `--compact-at`.
At the hard threshold, `self_compact` and `/safe-compact` behave exactly as before. A reply with no
usage (an error, or a provider that reports no cache) is treated as cold. `/safe-compact-info` shows
the current state (`cache warm (90% read, 1m ago)`, `cache cold`, or `cache unknown`).

This does not touch pi's Cache Warming setting, which keeps the cache alive while idle; the two
read the same usage numbers and neither writes to the other.

## What a compaction costs

Each segment that needs scoring costs one judgment request, plus one per verification
item. `judging.requests` counts these, not goal or window rankings. Scoring and verification always run to completion; the selections that turn a big tool result
into a pointer instead of a copy are an enrichment, and stop being asked for 20 seconds in. If the
handoff has still not finished at 90 seconds, or a phase would start after the clock is up, it is
discarded and pi's native summary runs. The compaction
details carry `judging.requests` and `judging.failed`, so a handoff missing a lost judgment does not
read as a clean one.

**Batching those requests was tried and rejected.** Measured on one real 58-segment span, against
Jev's own repeat of the identical request as the control:

| run | requests | judgments changed |
| --- | --- | --- |
| same request, both times (control) | 58 + 58 | 0 of 58 |
| segment scoring, 8 segments per request | 58 -> 8 | 6 of 58 |
| coverage, same request twice (control) | 58 + 58 | 2 of 58 |
| coverage, 8 checks per request | 58 -> 18 | 7 of 58 |

Worse than the drift was its direction: the segments that flipped to `keep_verbatim` carried 21k
tokens of verbatim copy where the unbatched run carried 0.6k, and verbatim copies are what push a
handoff past its target. The eval script below reports calls and seconds, so a future attempt can
be measured the same way.

**Bulky tool results are trimmed in the scoring request only.** A tool result or `!` run over 800
characters is scored from its first ~520 and last ~280 characters with a marker saying how many
characters were left out (`scoring-text.mjs`); the head says what ran and the tail says how it
ended. Secrets are masked before the cut, so a key block split in two cannot leave half of itself in
the request. Shorter results, and user and assistant messages, are sent as before (up to 1500
characters, head and tail). Only that copy is trimmed: the live context, the segments, the handoff
entries and the coverage and selection requests keep the full text. On a synthetic 65-segment,
tool-heavy session (20 tool results of 3-5k characters) the text sent for scoring fell from 32,229 to
18,911 characters and the scoring requests from 196,103 to 182,431 bytes (the fixed question set
dominates each request); real Jev produced a byte-identical handoff both ways.

`node scripts/safe-compact-eval.mjs` replays real sessions from `~/.pi/agent/sessions` to the hard
threshold and reports success, handoff size, tool-output share, and the calls and seconds of the
first attempt and a retry. It makes real TypeSafe calls.

## Does the handoff hold up?

Size says nothing about whether a handoff can be worked from, so
`node scripts/safe-compact-recall.mjs --session newest` asks Jev two things about a real one:
for the instructions the user had most recently given (stated, pointed at, or shown by the handoff to
be finished), does the handoff still carry them; and is each line of the handoff supported by the
session it replaced. Both are counts, not prose, and the session text is sampled evenly rather than
from the head, because a claim is usually about the end of a session.

Run over the handoffs in `~/.pi/agent/sessions`:

| handoff | instructions in force | conveyed | checkable claims | contradicted |
| --- | --- | --- | --- | --- |
| 38k chars, 69 segments | 2 | 2 | 6 | 0 |
| 41k chars, 80 segments | 6 | 1 | 5 | 0 |
| 49k chars, 116 segments | 3 | 0 | 0 of 12 (12 outside a 3% excerpt) | 0 |

**The rows above show 3 of 11 active instructions conveyed, and 0 of 11 checkable
claims contradicted.** Retention was the weak side in this small sample. No
contradictions were found among the claims that could be checked; that is not a
guarantee about claims outside the sample. The last three instructions in the
third session (the newest asks,
including one whose vocabulary does appear in the handoff) came back at mean p=0.13 and 0.29 on two
runs of the same input. Those two runs kept the same count (0 of 3) while the mean moved 0.16, so
read the counts, not the mean, and read them as a small sample: two to six instructions per session.

Claims outside the excerpt are counted but not scored: a 40k-character excerpt stands for 3-8% of
a 138-150k-token session, so *not_in_excerpt* is a limit of the exam, not evidence of invention.
A handoff past ~54k characters cannot ride in the state beside the fact it is being checked and is
refused with its size; the exam is for handoffs that fit.

## Files

`segment.mjs` (deterministic splitting), `handoff-rules.mjs` (safety-rule check, quoted-label marking, carried rules), `scoring-text.mjs` (the trimmed copy scoring sees), `judge.mjs` (every Jev question), `plan.mjs` (routing,
assembly, verification), `index.ts` (pi wiring).
