// Offline tests: a fake `ask` stands in for Jev, keyed on the question ids the
// real code sends. What is pinned: hard rules beat scores, uncertainty keeps,
// a coverage failure re-includes the segment, and nothing unverifiable ships.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import safeCompact from "../index.ts";
import { relevantLines } from "../judge.mjs";
import { judgeMoment } from "../../../shared/jev-moment.mjs";
import {
  buildBoundaryCompaction,
  classify,
  composeHandoff,
  cacheWarmth,
  decideTrigger,
  fitBudget,
  fitRepairs,
  memoizeAsk,
  planBoundary,
  projectBranchEntries,
} from "../plan.mjs";
import { validateRequest } from "../../../shared/systemone-request.mjs";
import { estimateTokens, segmentMessages } from "../segment.mjs";

const noul = (value) => ({ type: "noul", noul: value });

/** Canned Jev. `coverage` decides the reverse check; markers steer segment scoring. */
function fakeAsk({ coverage = () => 0.9, faithful = () => 0.9 } = {}) {
  return async ({ state, questions }) => {
    const answers = {};
    if ("disposition" in questions) {
      const text = state.segment.text;
      const constraint = text.includes("ALWAYS");
      const noise = text.includes("NOISE");
      const mid = text.includes("MIDMARK");
      const file = state.segment.tool === "read";
      let loadBearing = 0.3;
      if (mid) loadBearing = 0.9;
      else if (noise) loadBearing = 0.05;
      Object.assign(answers, {
        load_bearing: noul(loadBearing),
        user_constraint: noul(constraint ? 0.95 : 0.02),
        decision: noul(0.05),
        unresolved: noul(0.02),
        recoverable: noul(file ? 0.9 : 0.1),
        disposition: {
          type: "choice",
          choice: noise ? "drop" : "excerpt",
          confidence: 0.9,
        },
      });
      return { answers };
    }
    if ("rating" in questions) {
      answers.rating = noul(/GOALMARK|retry/.test(state.candidate) ? 0.9 : 0.1);
    } else if ("faithful" in questions) {
      answers.faithful = noul(faithful(state));
    } else if ("covered" in questions) {
      answers.covered = noul(coverage(state.segment, state.handoff));
    }
    return { answers };
  };
}

const user = (text) => ({ role: "user", content: text });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }] });

const transcript = () => [
  user("GOALMARK please fix the retry logic in the client"),
  user("ALWAYS use tabs, never spaces"),
  assistant("NOISE ok sure, looking now"),
  assistant("Reading the client file."),
];

test("every request composeHandoff sends passes the request validator, so none fails before Jev sees it", async () => {
  // User and assistant segments carry no tool: that must reach Jev as null, not
  // as a key JSON drops, or the validator rejects the request and every such
  // segment silently falls back to "keep".
  const ask = async (request) => {
    validateRequest(request);
    return fakeAsk()(request);
  };
  const result = await composeHandoff({
    messages: [...transcript(), user("ALWAYS run prettier before committing")],
    tokensBefore: 100000,
    ask,
  });
  assert.ok(result);
  assert.equal(result.details.safeCompact.judging.failed, 0);
});

test("hidden Lore injections never reach handoff scoring, even as adjacent context", async () => {
  const hidden = { role: "custom", customType: "lore", display: false };
  const requests = [];
  const result = await composeHandoff({
    messages: [
      user("Keep <lore_context>my example</lore_context>"),
      { ...hidden, content: "<lore_context>injected memory</lore_context>" },
      { ...hidden, display: true, content: "Visible Lore note" },
      { ...hidden, customType: "other", content: "Unrelated hidden note" },
    ],
    tokensBefore: 100000,
    ask: async (request) => {
      requests.push(request.state);
      return fakeAsk()(request);
    },
  });
  assert.ok(requests.length > 0);
  assert.doesNotMatch(JSON.stringify(requests), /injected memory/);
  assert.doesNotMatch(result.summary, /injected memory/);
  assert.match(result.summary, /<lore_context>my example<\/lore_context>/);
  assert.match(result.summary, /Visible Lore note/);
  assert.match(result.summary, /Unrelated hidden note/);
});

test("segmentMessages pairs tool results with their call's path and offset", () => {
  const segments = segmentMessages([
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "t1", name: "read", arguments: { path: "src/a.ts", offset: 101 } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "read",
      content: [{ type: "text", text: "line" }],
    },
  ]);
  assert.equal(segments[1].path, "src/a.ts");
  assert.equal(segments[1].offset, 101);
  assert.equal(segments[1].tool, "read");
});

function codemodeRead(code, output) {
  const call = { type: "toolCall", id: "c1", name: "codemode", arguments: { code } };
  const read = {
    id: "c1/1",
    name: "read",
    status: "ok",
    arguments: { path: "src/client.ts", offset: 101 },
  };
  return [
    { role: "assistant", content: [call] },
    {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "codemode",
      isError: false,
      nestedCalls: { complete: true, calls: [read] },
      content: [
        { type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
        { type: "text", text: output },
      ],
    },
  ];
}

const readScript = 'await tools.read({ path: "src/client.ts", offset: 101 })';

test("a direct codemode read points into the file, not the script header or read footer", async () => {
  const output = `\n${"line\n".repeat(24)}function retry() {}\n\n[8 more lines in file. Use offset=127 to continue.]`;
  for (const code of [`return ${readScript};`, `text(${readScript})`]) {
    const result = await composeHandoff({
      messages: [user("fix retry"), ...codemodeRead(code, output)],
      tokensBefore: 100000,
      ask: fakeAsk(),
    });
    assert.match(result.summary, /src\/client\.ts:126-126 \(starts: "function retry\(\) \{\}"\)/);
    assert.doesNotMatch(result.summary, /Script completed|more lines in file/);
  }
});

test("known rules and direct reads save judgments without losing rules or pointers", async () => {
  const rule = "Never deploy to production.";
  const preference = "ALWAYS use tabs";
  const scored = [];
  let requests = 0;
  const ask = fakeAsk();
  const result = await composeHandoff({
    messages: [
      user(rule),
      user(preference),
      readCall("r", "native.ts"),
      readResult("r", "retry here"),
      ...codemodeRead(`return ${readScript}`, "retry there"),
      ...codemodeRead(`return (${readScript}).trim()`, "derived answer"),
      { ...readResult("r", "permission denied"), isError: true },
    ],
    tokensBefore: 100000,
    ask: async (req) => {
      requests++;
      if (req.questions.disposition) scored.push(req.state.segment);
      return ask(req);
    },
  });
  assert.equal(requests, 6, "four segments and two goal candidates; no single-window rankings");
  assert.equal(scored.length, 4);
  assert.equal(result.details.safeCompact.judging.requests, 4);
  const assistants = scored.filter((s) => s.role === "assistant");
  assert.equal(assistants.length, 1);
  assert.match(assistants[0].text, /\.trim\(\)/);
  assert.deepEqual(
    scored.filter((s) => s.role === "toolResult").map((s) => s.tool),
    ["codemode", "read"],
  );
  assert.match(
    result.summary,
    /## Standing rules[^\n]*\n- Never deploy to production\.\n- ALWAYS use tabs/,
  );
  assert.match(result.summary, /native\.ts:1-1/);
  assert.match(result.summary, /src\/client\.ts:101-101/);
  assert.match(result.summary, /derived answer/);
});

test("only a standalone request with its own successful read pointer skips scoring", async () => {
  const mixed = readCall("mixed", "mixed.ts");
  mixed.content.push({ type: "toolCall", id: "b", name: "bash", arguments: { command: "pwd" } });
  const scored = [];
  const result = await composeHandoff({
    messages: [
      readCall("pending", "pending.ts"),
      readCall("failed", "failed.ts"),
      { ...readResult("failed", "permission denied\nCAUSE: permissions"), isError: true },
      readCall("empty", "empty.ts"),
      readResult("empty", ""),
      readCall("missing"),
      readResult("missing", "no path"),
      readCall("same", "first.ts"),
      readCall("same", "second.ts"),
      readResult("same", "ambiguous"),
      readCall("same", "pending-third.ts"),
      readResult("same", "late second result"),
      mixed,
      readResult("mixed", "line"),
      { ...readCall("error", "error.ts"), stopReason: "error" },
      readResult("error", "line"),
      readCall("ok", "ok.ts"),
      readResult("ok", "line"),
    ],
    tokensBefore: 100000,
    ask: async (req) => {
      if (req.questions.disposition && req.state.segment.role === "assistant") {
        scored.push(req.state.segment.text);
      }
      return fakeAsk()(req);
    },
  });
  assert.equal(scored.length, 9);
  assert.match(scored.join("\n"), /pending-third/);
  assert.doesNotMatch(result.summary, /pending-third\.ts:1-1/);
  assert.doesNotMatch(scored.join("\n"), /ok\.ts/);
  assert.match(result.summary, /CAUSE: permissions/);
  assert.match(result.summary, /pwd/);
  assert.match(result.summary, /ok\.ts:1-1/);
});

test("a read alongside a decision still gets faithfulness, coverage and repair", async () => {
  const decision = `MIDMARK ${"x".repeat(400)} keep the retry limit at three`;
  const mixed = assistant(decision);
  mixed.content.push(...readCall("r", "retry.ts").content);
  const checks = [];
  const result = await composeHandoff({
    messages: [mixed, readResult("r", "line")],
    tokensBefore: 100000,
    ask: async (req) => {
      if (req.questions.faithful) checks.push("faithful");
      if (req.questions.covered) checks.push("covered");
      return fakeAsk({ coverage: () => 0.1 })(req);
    },
  });
  assert.deepEqual(checks.sort(), ["covered", "faithful"]);
  assert.match(result.summary, /keep the retry limit at three/);
  assert.match(result.summary, /retry\.ts:1-1/);
});

test("ambiguous codemode output stays unattributed and retains its own text", () => {
  const direct = `return ${readScript}`;
  for (const [code, change] of [
    [`return (${readScript}).toUpperCase()`],
    [`text(${readScript}); return "another result"`],
    [`${readScript}; return "unrelated"`],
    [direct, (m) => (m.nestedCalls.complete = false)],
    [direct, (m) => m.nestedCalls.calls.push({ name: "read", status: "ok" })],
    [direct, (m) => (m.nestedCalls.calls[0].status = "error")],
    [direct, (m) => (m.nestedCalls.calls[0].arguments.offset = -1)],
    [direct, (m) => (m.isError = true)],
    [direct, (m) => m.content.push({ type: "text", text: "extra" })],
    [direct, (m) => (m.content[1].text = "==> text 1/2 <==\nanswer\n==> text 2/2 <==\nextra")],
    [direct, (m) => (m.details = { fullOutputPath: "/tmp/spill" })],
  ]) {
    const [call, result] = codemodeRead(code, "answer");
    change?.(result);
    const [, segment] = segmentMessages([call, result]);
    assert.equal(segment.tool, "codemode");
    assert.equal(segment.path, undefined);
    assert.match(segment.text, /answer/);
  }
});

test("estimateTokens is a calibrated estimate, not chars/4", () => {
  // Words cost one per six letters and any other symbol nine tenths, so code
  // and JSON estimate above the chars/4 rule this replaced, which undercounted
  // real sessions by 1.8x. A dead regex would also return 0 for whitespace, so
  // the non-zero branches are pinned with an exact count each.
  assert.equal(estimateTokens("   \n\t "), 0);
  assert.equal(estimateTokens("abcdefg"), 2);
  assert.equal(estimateTokens("1234"), 2);
  const json = JSON.stringify({ path: "src/client.ts", args: { offset: 101, recursive: true } });
  assert.ok(estimateTokens(json) > json.length / 4, "JSON is dearer than chars/4 says");
});

test("classify: hard rules beat the model, uncertainty keeps", () => {
  const seg = { tool: "read", path: "a.ts", role: "toolResult" };
  const base = { load_bearing: 0.1, recoverable: 0, disposition: "drop", confidence: 0.9 };
  assert.equal(classify(null, seg), "keep_verbatim");
  assert.equal(classify({ ...base, user_constraint: 0.5 }, { role: "user" }), "keep_verbatim");
  assert.equal(
    classify({ ...base, unresolved: 0.5 }, { role: "toolResult", tool: "bash" }),
    "keep_verbatim",
  );
  // Role scoping: a file that merely mentions a bug is not an unresolved error.
  assert.equal(classify({ ...base, unresolved: 0.9, user_constraint: 0.9 }, seg), "drop");
  assert.equal(classify(base, seg), "drop");
  assert.equal(classify({ ...base, confidence: 0.3 }, seg), "excerpt");
  assert.equal(classify({ ...base, load_bearing: 0.8 }, seg), "excerpt");
  assert.equal(classify({ ...base, disposition: "excerpt", recoverable: 0.9 }, seg), "point");
  assert.equal(
    classify({ ...base, disposition: "point" }, { tool: "bash", role: "toolResult" }),
    "excerpt",
  );
});

test("decideTrigger: below soft nothing, above hard always, between defers to the moment", () => {
  const args = { soft: 50, hard: 70 };
  assert.equal(decideTrigger({ ...args, percent: 40 }), "none");
  assert.equal(decideTrigger({ ...args, percent: null }), "none");
  assert.equal(decideTrigger({ ...args, percent: 75 }), "compact");
  assert.equal(decideTrigger({ ...args, percent: 60, moment: { clean: true } }), "compact");
  assert.equal(decideTrigger({ ...args, percent: 60, moment: { clean: false } }), "wait");
  assert.equal(decideTrigger({ ...args, percent: 60 }), "wait");
});

const usageOf = (input, cacheRead, cacheWrite = 0) => ({ input, cacheRead, cacheWrite });
const WARM = { minRatio: 0.7, maxAgeMs: 30 * 60_000, now: 1_000_000_000 };

test("decideTrigger: a warm cache holds the soft band, never the hard threshold", () => {
  const args = { soft: 50, hard: 70, warm: true };
  assert.equal(decideTrigger({ ...args, percent: 40 }), "none");
  assert.equal(decideTrigger({ ...args, percent: 60 }), "hold");
  assert.equal(decideTrigger({ ...args, percent: 60, moment: { clean: true } }), "hold");
  assert.equal(decideTrigger({ ...args, percent: 70, moment: { clean: false } }), "compact");
  assert.equal(decideTrigger({ ...args, percent: 75 }), "compact");
  assert.equal(
    decideTrigger({ ...args, warm: false, percent: 60, moment: { clean: true } }),
    "compact",
  );
});

test("cacheWarmth: mostly cache reads in the last 30 minutes is warm; cold or stale is not", () => {
  const recent = WARM.now - 2 * 60_000;
  const warm = cacheWarmth(
    { role: "assistant", timestamp: recent, usage: usageOf(1000, 9000) },
    WARM,
  );
  assert.equal(warm.warm, true);
  assert.equal(warm.ratio, 0.9);
  assert.equal(warm.ageMs, 2 * 60_000);

  // pi's `input` excludes cached tokens, so a cache write is uncached prompt too.
  assert.equal(
    cacheWarmth({ role: "assistant", timestamp: recent, usage: usageOf(0, 9000, 1000) }, WARM)
      .ratio,
    0.9,
  );
  assert.equal(
    cacheWarmth({ role: "assistant", timestamp: recent, usage: usageOf(0, 6000, 4000) }, WARM).warm,
    false,
  );
  assert.equal(
    cacheWarmth({ role: "assistant", timestamp: recent, usage: usageOf(10000, 0) }, WARM).warm,
    false,
  );
  assert.equal(
    cacheWarmth({ role: "assistant", timestamp: recent, usage: usageOf(0, 0) }, WARM).warm,
    false,
  );

  const old = WARM.now - 31 * 60_000;
  assert.equal(
    cacheWarmth({ role: "assistant", timestamp: old, usage: usageOf(1000, 9000) }, WARM).warm,
    false,
  );
  // Age is measured from when the response ended, not when the request started.
  const long = {
    role: "assistant",
    timestamp: old,
    durationMs: 20 * 60_000,
    usage: usageOf(1000, 9000),
  };
  assert.equal(cacheWarmth(long, WARM).warm, true);

  assert.equal(cacheWarmth(undefined, WARM), null);
  assert.equal(cacheWarmth({ role: "user", content: "hi" }, WARM), null);
});

test("judgeMoment: mid-flight or debugging is not clean, unknown is not clean", async () => {
  const ask = (values) => async () => ({
    answers: Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, v === null ? noul(null) : noul(v)]),
    ),
  });
  const run = (values) => judgeMoment({ recentText: "x", ask: ask(values) });
  assert.equal((await run({ mid_flight: 0.9, completed: 0.1, debugging: 0.1 })).clean, false);
  assert.equal((await run({ mid_flight: 0.1, completed: 0.1, debugging: 0.9 })).clean, false);
  assert.equal((await run({ mid_flight: 0.1, completed: 0.1, debugging: 0.1 })).clean, true);
  assert.equal((await run({ mid_flight: 0.9, completed: 0.9, debugging: 0.1 })).clean, true);
  assert.equal((await run({ mid_flight: null, completed: 0.9, debugging: 0.1 })).clean, false);
});

test("judgeMoment: a task switch that needs little history is clean even while unfinished", async () => {
  const answer = (v) => ({
    mid_flight: noul(0.1),
    completed: noul(0.1),
    debugging: noul(0.1),
    ...v,
  });
  const run = (values, extra = { currentRequest: "new", previousWork: "old" }) =>
    judgeMoment({ recentText: "x", ...extra, ask: async () => ({ answers: values }) });
  const switched = { switched_gears: noul(0.9), needs_history: { type: "score", score: 0.2 } };
  // Not finished (completed low) but mid_flight above the plain-clean bar of 0.4.
  const unsettled = answer({ mid_flight: noul(0.5), ...switched });
  assert.equal((await run(unsettled)).clean, true);
  assert.equal(
    (
      await run(
        answer({
          mid_flight: noul(0.5),
          ...switched,
          needs_history: { type: "score", score: 1.6 },
        }),
      )
    ).clean,
    false,
  );
  assert.equal((await run(answer({ mid_flight: noul(0.8), ...switched }))).clean, false);
  assert.equal(
    (await run(answer({ mid_flight: noul(0.5), ...switched, switched_gears: noul(0.3) }))).clean,
    false,
  );
  assert.equal(
    (
      await run(
        answer({
          mid_flight: noul(0.5),
          ...switched,
          needs_history: { type: "score", score: null },
        }),
      )
    ).clean,
    false,
  );
  // Without both sides to compare, the switch route is unavailable.
  assert.equal((await run(unsettled, {})).clean, false);
});

test("judgeMoment only sends the switch questions when there is something to compare", async () => {
  let sent;
  const ask = async ({ questions }) => ((sent = Object.keys(questions)), { answers: {} });
  await judgeMoment({ recentText: "x", ask });
  assert.deepEqual(sent, ["mid_flight", "completed", "debugging"]);
  await judgeMoment({ recentText: "x", currentRequest: "a", previousWork: "b", ask });
  assert.ok(sent.includes("switched_gears") && sent.includes("needs_history"));
});

test("composeHandoff keeps the constraint verbatim, drops noise, carries the note", async () => {
  const result = await composeHandoff({
    messages: transcript(),
    note: "next: run the client tests",
    tokensBefore: 100000,
    ask: fakeAsk(),
  });
  assert.match(result.summary, /## Goal\nGOALMARK/);
  assert.match(result.summary, /ALWAYS use tabs, never spaces/);
  assert.doesNotMatch(result.summary, /NOISE/);
  assert.match(result.summary, /## Agent note \(verbatim\)\nnext: run the client tests/);
  assert.equal(result.details.safeCompact.rounds, 1);
});

test("the first user message is pinned even when Jev would drop it", async () => {
  // It states the task the session exists for, and pi replaces everything
  // before the cut with this one handoff, so nothing else can carry it.
  const result = await composeHandoff({
    messages: [user("NOISE the very first thing the user asked for"), user("GOALMARK fix it")],
    tokensBefore: 100000,
    ask: fakeAsk(),
  });
  assert.ok(result);
  assert.match(result.summary, /NOISE the very first thing the user asked for/);
  // The task, plus the newest user message (carried one line, whatever Jev scored).
  assert.equal(result.details.safeCompact.pinned, 2);
  // Pinned, not verification-forced: nothing was checked, so no rebuild.
  assert.equal(result.details.safeCompact.forced, 0);
  assert.equal(result.details.safeCompact.rounds, 1);
});

test("the newest user messages ride along word for word, whatever Jev scored", async () => {
  // Jev would drop every NOISE message; the last 15 user messages are carried
  // anyway, one line each, because the newest asks are what a handoff loses.
  const messages = [user("GOALMARK first task")];
  for (let i = 1; i <= 20; i++) {
    messages.push(assistant(`NOISE working on it ${i}`), user(`NOISE request number ${i} please`));
  }
  const result = await composeHandoff({ messages, tokensBefore: 100000, ask: fakeAsk() });
  assert.ok(result);
  const section = result.summary.match(/## Recent user messages[^\n]*\n([\s\S]*?)(\n\n|$)/)?.[1];
  assert.ok(section, "has a recent user messages section");
  const lines = section.split("\n");
  assert.equal(lines.length, 15);
  assert.equal(lines[0], "- NOISE request number 6 please");
  assert.equal(lines[14], "- NOISE request number 20 please");
  assert.doesNotMatch(result.summary, /request number 5 please/);
  // Verbatim copies are pinned: nothing cuts them to fit the budget.
  assert.equal(result.details.safeCompact.pinned, 16); // first message + 15 recent
});

test("recent user messages are folded to one line and are not repeated", async () => {
  const messages = [
    user("GOALMARK first task"),
    assistant("sure"),
    user("NOISE first line\n\n   second   line\twith  gaps"),
    user("ALWAYS use tabs, never spaces"),
    user("NOISE last ask"),
  ];
  const result = await composeHandoff({ messages, tokensBefore: 100000, ask: fakeAsk() });
  assert.ok(result);
  assert.match(result.summary, /^- NOISE first line second line with gaps$/m);
  // A constraint is already carried verbatim in its own section, once.
  assert.equal(result.summary.match(/ALWAYS use tabs/g).length, 1);
  // The pinned first message is not repeated either: goal + its own entry.
  assert.equal(result.summary.match(/GOALMARK first task/g).length, 2);
  assert.match(result.summary, /^- NOISE last ask$/m);
});

test("a very long recent user message is capped to one short line", async () => {
  const long = `NOISE ${"word ".repeat(400)}`;
  const result = await composeHandoff({
    messages: [user("GOALMARK first task"), user(long), user("NOISE after")],
    tokensBefore: 100000,
    ask: fakeAsk(),
  });
  const line = result.summary.split("\n").find((l) => l.startsWith("- NOISE word word"));
  assert.ok(line);
  assert.ok(line.length <= 2 + 610, `capped, got ${line.length}`);
  assert.match(line, / … /);
});

test("a failed segment request is counted, and what it lost is kept, not dropped", async () => {
  let thrown = false;
  const ask = async (request) => {
    // Only the per-segment judgments: a rating (goal picking) has no such question.
    if ("load_bearing" in request.questions && !thrown) {
      thrown = true;
      throw new Error("TypeSafe 500");
    }
    return fakeAsk()(request);
  };
  const result = await composeHandoff({ messages: transcript(), tokensBefore: 100000, ask });
  assert.ok(result);
  // A null answer reads as uncertainty, so the lost segment is kept verbatim
  // rather than dropped — and the count says the judgment was lost, so a
  // degraded handoff does not look like a clean one.
  assert.equal(result.details.safeCompact.judging.failed, 1);
  assert.ok(result.details.safeCompact.judging.requests > 0);
});

test("a deterministic rule cannot hide the failure of every requested score", async () => {
  await assert.rejects(
    composeHandoff({
      messages: [user("Never deploy to production."), assistant("investigating")],
      tokensBefore: 100000,
      ask: async () => {
        throw new Error("offline");
      },
    }),
    /offline/,
  );
});

test("an expired clock refuses the handoff instead of shipping half a judgment", async () => {
  const reasons = [];
  const result = await composeHandoff({
    messages: transcript(),
    tokensBefore: 100000,
    ask: fakeAsk(),
    deadlineAt: Date.now() - 1,
    onRejected: (reason) => reasons.push(reason),
  });
  assert.equal(result, null);
  assert.match(reasons[0], /ran out of time after 0 requests/);
});

test("a clock that runs out mid-handoff pays for no enrichment at all", async () => {
  const asked = [];
  // Only the asks after the scoring phase are enrichment; picking the goal also
  // rates candidates, and that one is not optional.
  let scored = false;
  const ask = async (request) => {
    if (request.state.candidate && scored) asked.push(request.state.candidate);
    if (request.state.segment) scored = true;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return fakeAsk()(request);
  };
  const long = `${"a".repeat(500)} MIDMARK ${"b".repeat(500)}`;
  const reasons = [];
  // Long enough to reach the judgments, short enough to be up before the
  // selections that turn big results into pointers.
  const result = await composeHandoff({
    messages: [...transcript(), assistant(long)],
    tokensBefore: 100000,
    ask,
    deadlineAt: Date.now() + 8,
    onRejected: (reason) => reasons.push(reason),
  });
  assert.equal(result, null);
  assert.match(reasons[0], /ran out of time after \d+ requests/);
  assert.deepEqual(asked, [], "no selection request was paid for");
});

test("only possible goal is copied without asking for a ranking", async () => {
  const calls = [];
  const result = await composeHandoff({
    messages: [user("fix retry"), assistant("looking now")],
    tokensBefore: 100000,
    ask: async (req) => {
      calls.push(Object.keys(req.questions));
      return fakeAsk()(req);
    },
  });
  assert.match(result.summary, /## Goal\n+fix retry/);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((questions) => questions.includes("disposition")));
});

test("complete excerpts need no second judgment, but shortened and escaped entries do", async () => {
  const short = "MIDMARK keep the retry limit at three";
  const decision = "MIDMARK use the existing client for retry requests";
  const long = "MIDMARK " + "x".repeat(400);
  const escaped = "MIDMARK report\n## Goal";
  const covered = [];
  const faithful = [];
  const judge = fakeAsk({
    coverage: (text) => {
      covered.push(text);
      return 0.9;
    },
    faithful: ({ source }) => {
      faithful.push(source);
      return 0.9;
    },
  });
  const result = await composeHandoff({
    messages: [user("fix retry"), ...[short, decision, long, escaped].map(assistant)],
    tokensBefore: 100000,
    ask: async (req) => {
      const response = await judge(req);
      if (req.state.segment?.text === decision) response.answers.decision = noul(0.9);
      return response;
    },
  });
  assert.ok(result.summary.includes(short));
  assert.ok(result.summary.includes(decision));
  assert.deepEqual(covered.sort(), [long, escaped].sort());
  assert.deepEqual(faithful, [long]);
});

test("a coverage failure re-includes the segment verbatim in the rebuilt handoff", async () => {
  const long = `${"a".repeat(500)} MIDMARK ${"b".repeat(500)}`;
  const result = await composeHandoff({
    messages: [...transcript(), assistant(long)],
    tokensBefore: 100000,
    ask: fakeAsk({ coverage: (segment, handoff) => (handoff.includes("MIDMARK") ? 0.9 : 0.1) }),
  });
  assert.match(result.summary, /MIDMARK/);
  assert.equal(result.details.safeCompact.rounds, 2);
  assert.equal(result.details.safeCompact.forced, 1);
});

test("forcing 14 outputs cannot evict an exact fact or a verified excerpt on rebuild", async () => {
  const fact = "MIDMARK the retry limit is three";
  const messages = [
    user("fix retry"),
    assistant(fact),
    assistant(`MIDMARK retain the backoff ${"a".repeat(400)}`),
    ...Array.from({ length: 14 }, (_, i) => bashResult(`output ${i} ${"z".repeat(3000)}`)),
  ];
  const ask = fakeAsk({ faithful: ({ source }) => (source.startsWith("output") ? 0.1 : 0.9) });
  const result = await composeHandoff({ messages, tokensBefore: 20000, ask });
  assert.equal(result.details.safeCompact.forced, 14);
  assert.ok(result.summary.includes(fact));
  assert.match(result.summary, /retain the backoff/);

  const short = await composeHandoff({ messages, tokensBefore: 10000, ask });
  assert.ok(short.details.safeCompact.shortened > 0);
  assert.ok(estimateTokens(short.summary) < 5000, "a short span is not rejected as too large");

  const reasons = [];
  const tooLarge = await composeHandoff({
    messages: [user(`ALWAYS ${"keep this rule. ".repeat(240)}`), ...messages],
    tokensBefore: 1500,
    ask,
    onRejected: (reason) => reasons.push(reason),
  });
  assert.equal(tooLarge, null);
  assert.match(reasons[0], /60% of 1500 replaced tokens/);
});

test("many flagged outputs share a repair budget and each says where to find it whole", async () => {
  const flood = Array.from({ length: 40 }, (_, i) => ({
    ...bashResult(`output ${i} ${"word ".repeat(700)}`),
    timestamp: 1797000000000 + i,
  }));
  const rule = `ALWAYS ${"keep this rule. ".repeat(100)}`.trim();
  const messages = [user("fix retry"), user(rule), ...flood];
  const ask = fakeAsk({ faithful: ({ source }) => (source.startsWith("output") ? 0.1 : 0.9) });
  const compose = (restore) => composeHandoff({ messages, tokensBefore: 100000, ask, restore });

  const result = await compose({ path: "/tmp/t.jsonl", entries: 42 });
  const { forced, shortened } = result.details.safeCompact;
  assert.equal(forced, 40);
  assert.ok(shortened > 0 && shortened <= 40);
  const size = estimateTokens(result.summary);
  assert.ok(size < 9000, `40 outputs of about 700 tokens came to ${size}`);
  assert.ok(result.summary.includes(rule), "the user's rule is whole");
  const marks = [...result.summary.matchAll(/\[cut: (\d+)\]/g)].map((m) => Number(m[1]));
  assert.equal(marks.length, shortened);
  assert.ok(marks.every((at) => flood.some((m) => m.timestamp === at)));
  assert.match(
    result.summary,
    /An entry marked `\[cut: N\]` was shortened; searching for its N finds it whole\./,
  );

  const lost = await compose(undefined);
  assert.doesNotMatch(lost.summary, /\[cut: /, "no transcript, so no promise of one");
});

test("fitRepairs shortens tool output first, open problems last and the user never", () => {
  const entry = (role, section, weight = 1) => {
    const text = `${role} ${section} ${"word ".repeat(600)}`;
    return {
      segment: { role, text, at: 7 },
      disposition: "keep_verbatim",
      section,
      weight,
      text,
    };
  };
  const all = [
    entry("user", "context"),
    entry("assistant", "problems"),
    entry("assistant", "context"),
    entry("toolResult", "context", 0.9),
    entry("toolResult", "context", 0.6),
  ];
  const whole = (budget) =>
    fitRepairs(all, budget).map((e, i) => e.text.length === all[i].text.length);
  assert.deepEqual(whole(5000), [true, true, true, true, true]);
  assert.deepEqual(whole(2900), [true, true, true, true, false], "least load-bearing first");
  assert.deepEqual(whole(2000), [true, true, true, false, false]);
  assert.deepEqual(whole(1450), [true, true, false, false, false]);
  const tightest = fitRepairs(all, 0);
  assert.equal(tightest.length, 5, "nothing is dropped");
  assert.equal(tightest[0], all[0], "the user's words are untouched");
});

test("fitRepairs leaves a copy whole when cutting it would not make it smaller", () => {
  const text = `${"word ".repeat(61)}end`;
  const entry = {
    segment: { role: "toolResult", tool: "bash", text, at: 1797000000000 },
    disposition: "keep_verbatim",
    section: "context",
    weight: 1,
    text,
  };
  assert.ok(text.length > 300);
  assert.deepEqual(fitRepairs([entry], 0, { marks: true }), [entry]);
});

test("a huge flagged segment is re-included as a capped verbatim excerpt, not re-flagged forever", async () => {
  // Over VERBATIM_MAX, so the re-included copy is itself truncated. Comparing
  // that copy against its source would fail forever and never compact.
  const huge = `${"a".repeat(3000)} MIDMARK ${"b".repeat(3000)}`;
  const result = await composeHandoff({
    messages: [...transcript(), assistant(huge)],
    tokensBefore: 100000,
    ask: fakeAsk({ faithful: () => 0.1 }),
  });
  assert.ok(result);
  assert.match(result.summary, /a{100}/);
  assert.equal(result.details.safeCompact.forced, 1);
  assert.equal(result.details.safeCompact.rounds, 2);
});

test("an unusable verifier answer is not treated as a failure", async () => {
  const long = `${"a".repeat(500)} MIDMARK ${"b".repeat(500)}`;
  const result = await composeHandoff({
    messages: [...transcript(), assistant(long)],
    tokensBefore: 100000,
    ask: fakeAsk({ coverage: () => null }),
  });
  assert.ok(result);
});

test("verification runs once, so a judge that flips on a re-ask cannot churn rounds", async () => {
  // Under re-verification this sequence never settled: each round flipped a
  // segment that had already passed, so the third round still had a fresh
  // failure and the handoff was discarded as "not converged".
  const flips = new Map(
    [
      ["alpha", "x"],
      ["beta", "y"],
      ["gamma", "z"],
    ].map(([name, fill], index) => [`MIDMARK ${name} ${fill.repeat(400)}`, index + 1]),
  );
  const asks = new Map();
  const ask = fakeAsk({
    coverage: (text) => {
      const nth = (asks.get(text) ?? 0) + 1;
      asks.set(text, nth);
      return flips.get(text) === nth ? 0.1 : 0.9;
    },
  });
  const result = await composeHandoff({
    messages: [...transcript(), ...[...flips.keys()].map(assistant)],
    tokensBefore: 100000,
    ask,
  });
  assert.ok(result);
  assert.equal(result.details.safeCompact.forced, 1);
  assert.equal(result.details.safeCompact.rounds, 2);
  for (const count of asks.values()) assert.equal(count, 1);
});

test("a handoff not smaller than the transcript falls back with a size diagnostic", async () => {
  const reasons = [];
  assert.equal(
    await composeHandoff({
      messages: transcript(),
      tokensBefore: 10,
      ask: fakeAsk(),
      onRejected: (reason) => reasons.push(reason),
    }),
    null,
  );
  assert.equal(reasons.length, 1);
  assert.match(
    reasons[0],
    /handoff estimates \d+ tokens; must be below 6 \(60% of 10 replaced tokens\)/,
  );
});

test("composeHandoff throws when Jev is unreachable, so the caller falls back", async () => {
  const ask = async () => {
    throw new Error("TYPESAFE_API_KEY is not set");
  };
  await assert.rejects(
    composeHandoff({ messages: transcript(), tokensBefore: 100000, ask }),
    /TYPESAFE_API_KEY/,
  );
});

test("file pointers name real line ranges from the read offset", async () => {
  const lines = Array.from({ length: 60 }, (_, i) =>
    i === 29 ? "function retry() {" : `line ${i}`,
  );
  const result = await composeHandoff({
    messages: [
      user("GOALMARK fix it"),
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "t1",
            name: "read",
            arguments: { path: "src/a.ts", offset: 101 },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "read",
        content: [{ type: "text", text: lines.join("\n") }],
      },
    ],
    tokensBefore: 100000,
    ask: fakeAsk(),
  });
  assert.match(result.summary, /src\/a\.ts:126-150 \(starts: "line 25"\)/);
});

test("the extension registers its tools, commands and flags", () => {
  const seen = { tools: [], commands: [], flags: [], events: [] };
  safeCompact({
    registerTool: (d) => seen.tools.push(d.name),
    registerCommand: (name) => seen.commands.push(name),
    registerFlag: (name) => seen.flags.push(name),
    on: (name) => seen.events.push(name),
    getFlag: () => undefined,
  });
  assert.deepEqual(seen.tools, ["self_compact", "view_context"]);
  assert.deepEqual(seen.commands, ["safe-compact", "safe-compact-plan", "safe-compact-info"]);
  assert.deepEqual(seen.flags, [
    "compact-soft-at",
    "compact-at",
    "compact-cache-at",
    "compact-cache-for",
  ]);
  assert.deepEqual(seen.events.sort(), [
    "agent_settled",
    "before_agent_start",
    "session_before_compact",
    "session_compact",
    "turn_end",
  ]);
});

test("relevantLines keeps the lines a segment matches, even from the middle of a huge handoff", () => {
  const filler = (n) => Array.from({ length: n }, (_, i) => `- unrelated filler line number ${i}`);
  const handoff = [...filler(400), "- retry backoff lives in client.ts", ...filler(400)].join("\n");
  assert.ok(handoff.length > 12000);
  const shown = relevantLines(handoff, "retry backoff in client.ts");
  assert.ok(shown.includes("retry backoff lives in client.ts"));
  assert.ok(shown.length <= 12000);
  assert.equal(relevantLines("short", "anything"), "short");
});

// --- Inline boundary compaction -------------------------------------------

const project = (id, messages) => ({ sourceEntry: { id, type: "message" }, messages });
const projectCompaction = (id, summary, details, messages) => ({
  sourceEntry: { id, type: "compaction", summary, details },
  messages,
});
const readCall = (id, path) => ({
  role: "assistant",
  content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
});
const readResult = (callId, text) => ({
  role: "toolResult",
  toolCallId: callId,
  toolName: "read",
  content: [{ type: "text", text }],
});

/** `count` entries of roughly 950 estimated tokens each: a run of 5700 letters. */
const largeEntries = (count) =>
  Array.from({ length: count }, (_, i) =>
    project(`e${i}`, [user(`work ${i} ${"x".repeat(5700)}`)]),
  );

test("planBoundary: hidden Lore costs tokens but neither fills the segment cap nor makes a handoff alone", () => {
  const content = "x".repeat(18000);
  const lore = project("memory", [{ role: "custom", customType: "lore", display: false, content }]);
  const recent = project("recent", [user("keep me")]);
  assert.equal(planBoundary({ entries: [lore, recent], keepRecentTokens: 1 }), null);

  const work = Array.from({ length: 400 }, (_, i) => project("work" + i, [user("work")]));
  const plan = planBoundary({ entries: [lore, ...work, recent], keepRecentTokens: 1 });
  assert.equal(plan.firstKeptEntryId, "recent");
  assert.equal(
    plan.summarizedTokens,
    estimateTokens(content) + work.length * estimateTokens("work"),
  );
});

test("planBoundary: the kept span never starts at a tool result", () => {
  const entries = largeEntries(30);
  // A huge tool result sits just inside the budget boundary: the cut must land
  // after it, or the kept span begins with a result whose call was summarized.
  entries[25] = project("t25", [readResult("c25", "y".repeat(80000))]);
  // Below the tail plus that result, so the walk back crosses the budget on
  // the result itself: without the cut-point rule the kept span would open with
  // a tool result whose call had been summarized.
  const plan = planBoundary({ entries, keepRecentTokens: 15000 });
  assert.ok(plan);
  assert.equal(plan.firstKeptEntryId, "e26");
  assert.equal(
    entries.find((entry) => entry.sourceEntry.id === plan.firstKeptEntryId).messages[0].role,
    "user",
  );
});

test("planBoundary: carries the previous summary and file lists and skips hidden entries", () => {
  const entries = [
    projectCompaction(
      "c1",
      "OLD SUMMARY",
      { readFiles: ["src/old.ts"], modifiedFiles: ["src/changed.ts"] },
      [{ role: "compactionSummary", summary: "OLD SUMMARY" }],
    ),
    { sourceEntry: { id: "c0", type: "compaction", summary: "OLDER" }, messages: [] },
    ...largeEntries(30),
  ];
  const plan = planBoundary({ entries, keepRecentTokens: 20000 });
  assert.ok(plan);
  assert.equal(plan.previousSummary, "OLD SUMMARY");
  assert.deepEqual(plan.fileLists.readFiles, ["src/old.ts"]);
  assert.deepEqual(plan.fileLists.modifiedFiles, ["src/changed.ts"]);
  assert.ok(plan.firstKeptEntryId.startsWith("e"));
  assert.ok(!plan.messages.some((message) => message.role === "compactionSummary"));
});

test("planBoundary: nothing to compact when small or cut-point-free", () => {
  assert.equal(
    planBoundary({
      entries: [project("u1", [user("hi")]), project("a1", [assistant("hello")])],
      keepRecentTokens: 20000,
    }),
    null,
  );
  assert.equal(
    planBoundary({
      entries: [project("t1", [readResult("c1", "y".repeat(8000))])],
      keepRecentTokens: 1,
    }),
    null,
  );
});

test("planBoundary: refuses a compaction that would summarize almost nothing", () => {
  // The huge tool result sits in the kept tail, so the cut falls back to the
  // assistant call and the summarized range is only the tiny user prompt.
  const entries = [
    project("u1", [user("read the big file")]),
    project("a1", [readCall("c1", "big.txt")]),
    project("r1", [readResult("c1", "y".repeat(80000))]),
  ];
  assert.equal(planBoundary({ entries, keepRecentTokens: 20000 }), null);
});

test("planBoundary counts only completed nested operations even if the script fails", () => {
  const entries = largeEntries(30);
  entries[2] = project("e2", [
    {
      role: "toolResult",
      toolName: "codemode",
      isError: true,
      content: "script failed",
      nestedCalls: {
        complete: false,
        calls: [
          { name: "read", status: "ok", arguments: { path: "source.js" } },
          { name: "edit", status: "error", arguments: { path: "source.js" } },
          { name: "write", status: "unfinished", arguments: { path: "unknown.js" } },
          { name: "write", status: "ok", arguments: { path: "created.js" } },
          { name: "read", status: "error", arguments: { path: "missing.js" } },
        ],
      },
    },
  ]);
  assert.deepEqual(planBoundary({ entries, keepRecentTokens: 20000 }).fileLists, {
    readFiles: ["source.js"],
    modifiedFiles: ["created.js"],
  });
});

test("buildBoundaryCompaction: verified draft carries the note and file lists", async () => {
  const entries = largeEntries(30);
  entries[0] = project("e0", [user(`GOALMARK fix the retry logic ${"x".repeat(3600)}`)]);
  entries[1] = project("e1", [user(`ALWAYS use tabs ${"x".repeat(3600)}`)]);
  entries[2] = project("e2", [readCall("c2", "src/client.ts")]);
  entries[3] = project("e3", [readResult("c2", `retry code ${"x".repeat(3600)}`)]);
  const result = await buildBoundaryCompaction({
    entries,
    keepRecentTokens: 20000,
    note: "next: run the tests",
    ask: fakeAsk(),
  });
  assert.ok(result);
  assert.match(result.summary, /GOALMARK fix the retry logic/);
  assert.match(result.summary, /ALWAYS use tabs/);
  assert.match(result.summary, /next: run the tests/);
  assert.deepEqual(result.details.readFiles, ["src/client.ts"]);
  // The draft summarizes exactly the span planBoundary chose, not a shorter or
  // longer one: the entry count is whatever that cut is.
  assert.equal(
    result.details.safeCompact.segments,
    planBoundary({ entries, keepRecentTokens: 20000 }).messages.length,
  );
});

test("buildBoundaryCompaction: shrinkage includes the previous summary being replaced", async () => {
  const previousSummary = "earlier context ".repeat(400);
  const entries = [
    projectCompaction("old", previousSummary, {}, [
      { role: "compactionSummary", summary: previousSummary },
    ]),
    ...largeEntries(6),
  ];
  const result = await buildBoundaryCompaction({
    entries,
    keepRecentTokens: 2000,
    ask: fakeAsk(),
  });
  assert.ok(result, "a handoff replacing the old summary and new messages should compact");
});

test("buildBoundaryCompaction: nothing worth compacting returns null, not a failed handoff", async () => {
  const result = await buildBoundaryCompaction({
    entries: [project("u1", [user("hi")]), project("a1", [assistant("hello")])],
    keepRecentTokens: 20000,
    ask: fakeAsk(),
  });
  assert.equal(result, null);
});

test("planBoundary: a long history is summarized in capped chunks, not refused", () => {
  const entries = largeEntries(500);
  const plan = planBoundary({ entries, keepRecentTokens: 20000 });
  assert.ok(plan);
  // One handoff must stay within the segment budget composeHandoff can verify;
  // the next boundary compacts the rest.
  assert.equal(plan.messages.length, 400);
  assert.equal(plan.firstKeptEntryId, "e400");
});

test("composeHandoff names the way back, and counts it against the budget", async () => {
  const restore = { path: "~/.pi/agent/safe-compact/1759.jsonl", entries: 412 };
  const messages = [...transcript(), assistant("x".repeat(4000)), assistant("y".repeat(4000))];
  const without = await composeHandoff({ messages, tokensBefore: 100000, ask: fakeAsk() });
  const withWayBack = await composeHandoff({
    messages,
    tokensBefore: 100000,
    ask: fakeAsk(),
    restore,
  });
  assert.ok(without && withWayBack);
  assert.doesNotMatch(without.summary, /Full transcript/);
  assert.match(withWayBack.summary, /~\/\.pi\/agent\/safe-compact\/1759\.jsonl` \(412 entries/);
  assert.match(withWayBack.summary, /rg -n '<term>' ~\/\.pi\/agent\/safe-compact\/1759\.jsonl/);
  // It is not an entry, so fitBudget can never cut it — and it is measured, so
  // the handoff stays inside the same target with it.
  assert.ok(withWayBack.details.safeCompact.kept <= without.details.safeCompact.kept);
});

test("a way back too long to fit is refused, not shipped over budget", async () => {
  const messages = [...transcript(), assistant("x".repeat(4000))];
  // A path nobody would have, to put the fixed sections alone over the size
  // guard: if the recovery line were not measured, this would ship.
  const restore = { path: `~/.pi/agent/safe-compact/${"9".repeat(200000)}.jsonl`, entries: 1 };
  const reasons = [];
  const result = await composeHandoff({
    messages,
    tokensBefore: 3000,
    ask: fakeAsk(),
    restore,
    onRejected: (reason) => reasons.push(reason),
  });
  assert.equal(result, null);
  assert.match(reasons[0], /handoff estimates \d+ tokens; must be below/);
});

test("an ambiguous faithfulness score keeps the excerpt instead of forcing it verbatim", async () => {
  const long = `${"a".repeat(500)} MIDMARK ${"b".repeat(500)}`;
  const result = await composeHandoff({
    messages: [...transcript(), assistant(long)],
    tokensBefore: 100000,
    ask: fakeAsk({ faithful: () => 0.4 }),
  });
  assert.ok(result);
  assert.equal(result.details.safeCompact.forced, 0);
});

test("turn_end commits a compaction draft instead of aborting through ctx.compact", async () => {
  const { handlers, tools, ctx, snapshots, cleanup } = wiring();
  try {
    const event = { entries: [], context: { contextEntries: largeEntries(30) }, toolResults: [] };
    const result = await handlers.get("turn_end")(event, ctx);

    assert.equal(ctx.compacted, false);
    assert.equal(result.continue, undefined);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].type, "compaction");
    assert.equal(typeof result.entries[0].firstKeptEntryId, "string");
    assert.ok(result.entries[0].details.safeCompact);
    // The pre-compaction transcript goes under the agent dir: a dump inside the
    // working tree is one `git add -A` from being committed, and the handoff
    // that names it is the only thing that keeps it alive.
    const snapshotFiles = readdirSync(snapshots);
    assert.equal(snapshotFiles.length, 1);
    assert.ok(readFileSync(join(snapshots, snapshotFiles[0]), "utf8").trim().length > 0);
    assert.equal(existsSync(join(ctx.cwd, ".pi")), false);
    assert.match(result.entries[0].summary, /## Full transcript \(searchable\)/);
    assert.match(result.entries[0].summary, new RegExp(snapshots));
    assert.match(result.entries[0].summary, /rg -n '<term>'/);

    // The tool schedules the same boundary compaction even below the soft
    // threshold, and still never aborts.
    ctx.getContextUsage = () => ({ tokens: 30000, contextWindow: 40000, percent: 5 });
    await tools
      .get("self_compact")
      .execute("id", { note: "next: ship it" }, undefined, undefined, ctx);
    const requested = await handlers.get("turn_end")(event, ctx);
    assert.equal(ctx.compacted, false);
    assert.match(requested.entries[0].summary, /next: ship it/);

    // Below soft with no request, the handler leaves the turn alone.
    assert.equal(await handlers.get("turn_end")(event, ctx), undefined);
  } finally {
    cleanup();
  }
});

test("a 1M window is measured against the capped window, so 220K tokens is past the hard threshold", async () => {
  const { handlers, ctx, cleanup } = wiring();
  try {
    const event = { entries: [], context: { contextEntries: largeEntries(30) }, toolResults: [] };
    ctx.getContextUsage = () => ({ tokens: 22000, contextWindow: 1_000_000, percent: 2.2 });
    assert.equal(await handlers.get("turn_end")(event, ctx), undefined);

    ctx.getContextUsage = () => ({ tokens: 220000, contextWindow: 1_000_000, percent: 22 });
    const result = await handlers.get("turn_end")(event, ctx);
    assert.equal(result.entries[0].type, "compaction");
  } finally {
    cleanup();
  }
});

test("session_before_compact merges previous details into the handoff file lists", async () => {
  const { handlers, ctx, cleanup } = wiring();
  try {
    const result = await handlers.get("session_before_compact")(
      {
        preparation: {
          messagesToSummarize: [user(`GOALMARK fix the retry ${"x".repeat(200)}`)],
          turnPrefixMessages: [],
          previousSummary: undefined,
          tokensBefore: 100000,
          firstKeptEntryId: "keep-1",
          fileOps: { read: new Set(["src/new.ts"]), written: new Set(), edited: new Set() },
        },
        branchEntries: [
          {
            type: "compaction",
            details: {
              safeCompact: { segments: 1 },
              readFiles: ["src/old.ts"],
              modifiedFiles: ["src/changed.ts"],
            },
          },
        ],
      },
      ctx,
    );
    assert.deepEqual(result.compaction.details.readFiles, ["src/new.ts", "src/old.ts"]);
    assert.deepEqual(result.compaction.details.modifiedFiles, ["src/changed.ts"]);
  } finally {
    cleanup();
  }
});

/** A stub pi whose snapshots land under a temp dir instead of the agent dir. */
function wiring(ask = fakeAsk(), flags = {}) {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const notices = [];
  safeCompact(
    {
      registerTool: (definition) => tools.set(definition.name, definition),
      registerCommand: (name, definition) => commands.set(name, definition),
      registerFlag: () => {},
      on: (name, handler) => handlers.set(name, handler),
      getFlag: (name) => flags[name],
      getSettings: () => ({ compaction: { keepRecentTokens: 20000 } }),
    },
    { ask },
  );
  const cwd = mkdtempSync(join(tmpdir(), "safe-compact-"));
  const snapshots = mkdtempSync(join(tmpdir(), "safe-compact-snap-"));
  const previousSnapshotDir = process.env.PI_SAFE_COMPACT_DIR;
  process.env.PI_SAFE_COMPACT_DIR = snapshots;
  const ctx = {
    cwd,
    compacted: false,
    compact() {
      this.compacted = true;
    },
    getContextUsage: () => ({ tokens: 30000, contextWindow: 40000, percent: 80 }),
    ui: { notify: (title, level) => notices.push({ title, level }) },
    sessionManager: { getBranch: () => [] },
  };
  return {
    handlers,
    tools,
    commands,
    ctx,
    notices,
    snapshots,
    cleanup: () => {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(snapshots, { recursive: true, force: true });
      if (previousSnapshotDir === undefined) delete process.env.PI_SAFE_COMPACT_DIR;
      else process.env.PI_SAFE_COMPACT_DIR = previousSnapshotDir;
    },
  };
}

test("a rejected handoff leaves no transcript snapshot behind", async () => {
  const { handlers, ctx, snapshots, cleanup } = wiring(async () => {
    throw new Error("TypeSafe unreachable");
  });
  try {
    const event = { entries: [], context: { contextEntries: largeEntries(30) } };
    assert.equal(await handlers.get("turn_end")(event, ctx), undefined);
    // Nothing points at the snapshot, so nothing keeps it: a native compaction
    // still has pi's own session log.
    assert.deepEqual(readdirSync(snapshots), []);
  } finally {
    cleanup();
  }
});

test("session_before_compact skips writing a snapshot when the branch is empty", async () => {
  const { handlers, ctx, snapshots, cleanup } = wiring();
  try {
    const messages = largeEntries(30).map((entry) => entry.message);
    await handlers.get("session_before_compact")(
      {
        preparation: {
          messagesToSummarize: messages,
          turnPrefixMessages: [],
          previousSummary: undefined,
          firstKeptEntryId: "m29",
          tokensBefore: 30000,
          fileOps: { read: new Set(), edited: new Set(), written: new Set() },
        },
        branchEntries: [],
      },
      ctx,
    );
    assert.deepEqual(readdirSync(snapshots), []);
  } finally {
    cleanup();
  }
});

test("turn_end stays silent when there is nothing worth compacting", async () => {
  const { handlers, ctx, notices, cleanup } = wiring();
  try {
    const event = { entries: [], context: { contextEntries: [project("u1", [user("hi")])] } };
    assert.equal(await handlers.get("turn_end")(event, ctx), undefined);
    assert.deepEqual(notices, []);
  } finally {
    cleanup();
  }
});

test("turn_end warns when a planned handoff cannot be verified", async () => {
  const { handlers, ctx, notices, cleanup } = wiring();
  try {
    // A planned span whose handoff is almost all verbatim constraints: the
    // size guard rejects it, which is the case the warning exists for.
    const entries = [
      project("c0", [user(`ALWAYS keep tabs ${"x".repeat(6580)}`)]),
      project("c1", [user(`ALWAYS keep tabs ${"x".repeat(6580)}`)]),
      project("e2", [assistant("y".repeat(12000))]),
      project("e3", [assistant("y".repeat(12000))]),
      project("e4", [assistant("y".repeat(12000))]),
      project("e5", [assistant("y".repeat(12000))]),
    ];
    const event = { entries: [], context: { contextEntries: entries } };
    assert.equal(await handlers.get("turn_end")(event, ctx), undefined);
    const warnings = notices.filter((notice) => notice.level === "warning");
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0].title,
      /safe-compact: handoff estimates \d+ tokens; must be below \d+ \(60% of \d+ replaced tokens\), pi compacts when this run settles/,
    );

    // The same context next turn is not retried: it would be rejected the same way.
    assert.equal(await handlers.get("turn_end")(event, ctx), undefined);
    assert.equal(notices.filter((notice) => notice.level === "warning").length, 1);

    // An aborted run is left alone; a settled one hands over to pi's compaction.
    await handlers.get("agent_settled")({ aborted: true }, ctx);
    assert.equal(ctx.compacted, false);
    await handlers.get("agent_settled")({ aborted: false }, ctx);
    assert.equal(ctx.compacted, true);
  } finally {
    cleanup();
  }
});

const bashResult = (text, isError = false) => ({
  role: "toolResult",
  toolName: "bash",
  isError,
  content: [{ type: "text", text }],
});

test("classify: tool output is excerpted unless it is an error; reads become pointers", () => {
  const scores = { disposition: "keep_verbatim", confidence: 0.9, recoverable: 0.9 };
  const [bash, failed, read] = segmentMessages([
    bashResult("ok"),
    bashResult("boom", true),
    readResult("c1", "line"),
  ]);
  read.path = "src/a.ts";
  assert.equal(classify(scores, bash), "excerpt");
  assert.equal(classify(scores, failed), "keep_verbatim");
  assert.equal(classify(scores, read), "point");
});

test("fitBudget: cuts the least load-bearing first and never touches pinned entries", () => {
  const segment = (text, role = "toolResult") => ({ role, tool: "bash", text });
  const entry = (text, extra) => ({
    segment: segment(text),
    disposition: "keep_verbatim",
    section: "context",
    text,
    lossy: false,
    pinned: false,
    weight: 0.5,
    ...extra,
  });
  const entries = [
    entry("p".repeat(4000), { pinned: true, weight: 0 }),
    entry("a".repeat(4000), { weight: 0.9 }),
    entry("b".repeat(4000), { weight: 0.1 }),
    { ...entry("decision"), disposition: "excerpt", section: "decisions", weight: 0 },
  ];
  assert.equal(fitBudget(entries, 100000), entries);

  // Each 4000-char verbatim copy costs ~670 tokens under estimateTokens, so
  // this buys room for one of them to be cut and the other to stay verbatim.
  const fitted = fitBudget(entries, 1500);
  assert.equal(fitted[0], entries[0]);
  assert.equal(
    fitted[1],
    entries[1],
    "the load-bearing copy survives when the cheap one is enough",
  );
  assert.equal(fitted[2].disposition, "excerpt");
  assert.ok(fitted[2].text.length < 400);

  // Tighter than every excerpt allows: plain context goes, decisions and pins stay.
  const tight = fitBudget(entries, 10);
  assert.deepEqual(
    tight.map((e) => e.section),
    ["context", "decisions"],
  );
  assert.equal(tight[0].pinned, true);
});

test("composeHandoff fits a tool-heavy span that verbatim copies would push past the size limit", async () => {
  const messages = [user("GOALMARK fix the retry logic")];
  for (let i = 0; i < 30; i++) {
    messages.push(assistant(`run ${i}`), bashResult(`output ${i} ${"z".repeat(3000)}`));
  }
  const keepEverything = async ({ questions, state }) => {
    if ("disposition" in questions) {
      return {
        answers: {
          load_bearing: noul(0.5),
          user_constraint: noul(0),
          decision: noul(0),
          unresolved: noul(0),
          recoverable: noul(0.9),
          disposition: { type: "choice", choice: "keep_verbatim", confidence: 0.9 },
        },
      };
    }
    return fakeAsk()({ questions, state });
  };
  const tokensBefore = 30 * 800;
  const result = await composeHandoff({ messages, tokensBefore, ask: keepEverything });
  assert.ok(result);
  assert.ok(result.summary.length / 4 <= tokensBefore * 0.25, "within the target");
});

test("memoizeAsk answers an identical request once, ignores the signal and keeps no failures", async () => {
  let calls = 0;
  let fail = true;
  const ask = memoizeAsk(async (request) => {
    calls++;
    if (fail) throw new Error("down");
    return { answers: { echo: request.state } };
  });
  await assert.rejects(ask({ state: 1, questions: {} }));
  fail = false;
  const first = await ask({ state: 1, questions: {}, signal: new AbortController().signal });
  const again = await ask({ state: 1, questions: {} });
  await ask({ state: 2, questions: {} });
  assert.equal(first, again);
  assert.equal(calls, 3);
});

test("a flagged tool result that can be re-run comes back as a pointer, other flags verbatim", async () => {
  const output = `BIGOUT ${"q".repeat(3000)}`;
  const messages = [
    user("GOALMARK fix the retry logic"),
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "npm test" } }],
    },
    {
      role: "toolResult",
      toolCallId: "b1",
      toolName: "bash",
      content: [{ type: "text", text: output }],
    },
    assistant(`MINDMARK we settled on exponential backoff ${"m".repeat(1200)}`),
  ];
  const ask = async ({ questions, state }) => {
    if ("disposition" in questions) {
      const text = state.segment.text;
      return {
        answers: {
          load_bearing: noul(/BIGOUT|MINDMARK/.test(text) ? 0.9 : 0.1),
          user_constraint: noul(0),
          decision: noul(0),
          unresolved: noul(0),
          recoverable: noul(text.includes("BIGOUT") ? 0.9 : 0.1),
          disposition: { type: "choice", choice: "excerpt", confidence: 0.9 },
        },
      };
    }
    // Coverage fails both important segments; everything else passes.
    if ("covered" in questions) return { answers: { covered: noul(0.1) } };
    return fakeAsk()({ questions, state });
  };
  const result = await composeHandoff({ messages, tokensBefore: 100000, ask });
  assert.ok(result);
  assert.match(result.summary, /\$ npm test \(output not kept; re-run only if safe\)/);
  assert.doesNotMatch(result.summary, /q{400}/, "the output is not copied back");
  assert.match(result.summary, /m{1000}/, "an unrecoverable flag still comes back verbatim");
  assert.equal(result.details.safeCompact.pointed, 1);
  assert.equal(result.details.safeCompact.forced, 1);
});

test("between soft and hard, a 'not yet' is not re-judged until the context has grown", async () => {
  let asked = 0;
  const { handlers, ctx, cleanup } = wiring(async () => {
    asked++;
    throw new Error("TypeSafe unreachable");
  });
  try {
    const event = { entries: [], context: { contextEntries: largeEntries(30) } };
    const at = (tokens, percent) => {
      ctx.getContextUsage = () => ({ tokens, contextWindow: 40000, percent });
    };
    at(24000, 60);
    await handlers.get("turn_end")(event, ctx);
    const oneJudgment = asked; // one judgment is several questions
    assert.ok(oneJudgment > 0);
    for (let i = 0; i < 2; i++) assert.equal(await handlers.get("turn_end")(event, ctx), undefined);
    assert.equal(asked, oneJudgment, "more turns at the same size cost nothing");

    at(36000, 60);
    await handlers.get("turn_end")(event, ctx);
    assert.equal(asked, oneJudgment * 2, "10k more tokens earns another look");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Cache-aware hold: the soft band leaves a warm prompt cache alone.

/** Jev says every moment is clean, so only the cache can stop a soft-band compaction. */
const cleanMomentAsk = () => {
  const inner = fakeAsk();
  const counts = { moments: 0 };
  const ask = async (request) => {
    if ("mid_flight" in request.questions) {
      counts.moments++;
      return {
        answers: { mid_flight: noul(0.1), completed: noul(0.9), debugging: noul(0.1) },
      };
    }
    return inner(request);
  };
  return { ask, counts };
};

const lastTurn = ({ ageMs = 60_000, input = 1000, cacheRead = 9000 } = {}) => ({
  type: "message",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    timestamp: Date.now() - ageMs,
    usage: usageOf(input, cacheRead),
  },
});

/** A wired session in the soft band (60%, soft 50, hard 70) with `turn` as its last reply. */
function bandSession(turn, flags) {
  const { ask, counts } = cleanMomentAsk();
  const session = wiring(ask, flags);
  session.counts = counts;
  session.ctx.sessionManager = { getBranch: () => (turn ? [turn] : []) };
  session.ctx.getContextUsage = () => ({ tokens: 24000, contextWindow: 40000, percent: 60 });
  session.event = { entries: [], context: { contextEntries: largeEntries(30) }, toolResults: [] };
  return session;
}

test("soft band: a warm, recent cache holds off compacting and says so once", async () => {
  const { handlers, ctx, event, notices, counts, cleanup } = bandSession(lastTurn());
  try {
    assert.equal(await handlers.get("turn_end")(event, ctx), undefined);
    assert.equal(await handlers.get("turn_end")(event, ctx), undefined);
    assert.equal(counts.moments, 0, "holding costs no Jev judgment");
    const holds = notices.filter((n) => /holding off compacting/.test(n.title));
    assert.equal(holds.length, 1, "one notice per hold, not one per turn");
    assert.match(holds[0].title, /cache 90%/);
  } finally {
    cleanup();
  }
});

test("soft band: a cold cache compacts at a clean moment, as before", async () => {
  const { handlers, ctx, event, notices, cleanup } = bandSession(
    lastTurn({ input: 9000, cacheRead: 1000 }),
  );
  try {
    const result = await handlers.get("turn_end")(event, ctx);
    assert.equal(result.entries[0].type, "compaction");
    assert.equal(notices.filter((n) => /holding off/.test(n.title)).length, 0);
  } finally {
    cleanup();
  }
});

test("soft band: no usage on the last turn means no hold", async () => {
  const { handlers, ctx, event, cleanup } = bandSession(null);
  try {
    assert.equal((await handlers.get("turn_end")(event, ctx)).entries[0].type, "compaction");
  } finally {
    cleanup();
  }
});

test("soft band: a warm cache older than 30 minutes no longer holds", async () => {
  const { handlers, ctx, event, cleanup } = bandSession(lastTurn({ ageMs: 31 * 60_000 }));
  try {
    assert.equal((await handlers.get("turn_end")(event, ctx)).entries[0].type, "compaction");
  } finally {
    cleanup();
  }
});

test("soft band: the ratio and the window are flags", async () => {
  const strict = bandSession(lastTurn({ input: 2000, cacheRead: 8000 }), {
    "compact-cache-at": "95",
  });
  const short = bandSession(lastTurn({ ageMs: 10 * 60_000 }), { "compact-cache-for": "5" });
  try {
    for (const session of [strict, short]) {
      const result = await session.handlers.get("turn_end")(session.event, session.ctx);
      assert.equal(result.entries[0].type, "compaction");
    }
  } finally {
    strict.cleanup();
    short.cleanup();
  }
});

test("a hold ends when the cache goes cold, and a later hold is announced again", async () => {
  const { handlers, ctx, event, notices, cleanup } = bandSession(lastTurn());
  try {
    await handlers.get("turn_end")(event, ctx);
    ctx.sessionManager = { getBranch: () => [lastTurn({ input: 9000, cacheRead: 0 })] };
    ctx.getContextUsage = () => ({ tokens: 36000, contextWindow: 40000, percent: 60 });
    assert.equal((await handlers.get("turn_end")(event, ctx)).entries[0].type, "compaction");
    ctx.sessionManager = { getBranch: () => [lastTurn()] };
    await handlers.get("turn_end")(event, ctx);
    assert.equal(notices.filter((n) => /holding off/.test(n.title)).length, 2);
  } finally {
    cleanup();
  }
});

test("at the hard threshold a warm cache does not hold", async () => {
  const { handlers, ctx, event, notices, cleanup } = bandSession(lastTurn());
  try {
    ctx.getContextUsage = () => ({ tokens: 30000, contextWindow: 40000, percent: 80 });
    assert.equal((await handlers.get("turn_end")(event, ctx)).entries[0].type, "compaction");
    assert.equal(notices.filter((n) => /holding off/.test(n.title)).length, 0);
  } finally {
    cleanup();
  }
});

test("self_compact and /safe-compact ignore a warm cache", async () => {
  const { handlers, tools, commands, ctx, event, cleanup } = bandSession(lastTurn());
  try {
    await tools.get("self_compact").execute("id", { note: "go" }, undefined, undefined, ctx);
    const result = await handlers.get("turn_end")(event, ctx);
    assert.match(result.entries[0].summary, /go/);

    assert.equal(ctx.compacted, false);
    await commands.get("safe-compact").handler("", ctx);
    assert.equal(ctx.compacted, true);
  } finally {
    cleanup();
  }
});

test("/safe-compact-info reports whether the cache is warm", async () => {
  const warm = bandSession(lastTurn());
  const cold = bandSession(lastTurn({ input: 9000, cacheRead: 0 }));
  try {
    await warm.commands.get("safe-compact-info").handler("", warm.ctx);
    assert.match(warm.notices.at(-1).title, /cache warm \(90% read, 1m ago\)/);
    await cold.commands.get("safe-compact-info").handler("", cold.ctx);
    assert.match(cold.notices.at(-1).title, /cache cold/);
  } finally {
    warm.cleanup();
    cold.cleanup();
  }
});

test("view_context and /safe-compact-info show prompt section sizes and tool footprint as estimates", async () => {
  const h = wiring();
  try {
    h.ctx.getContextUsage = () => ({ tokens: 1000, contextWindow: 40000, percent: 2.5 });
    const sections = { plan_mode: "word ".repeat(400), router_playbook: "short" };
    const event = { systemPromptOptions: { sections } };
    await h.handlers.get("before_agent_start")(event, h.ctx);
    // Observing the prompt must not change it.
    assert.deepEqual(Object.keys(event.systemPromptOptions.sections), [
      "plan_mode",
      "router_playbook",
    ]);
    assert.equal(event.systemPromptOptions.sections.plan_mode, "word ".repeat(400));

    const out = await h.tools.get("view_context").execute("id", {}, undefined, undefined, h.ctx);
    const info = JSON.parse(out.content[0].text);
    assert.equal(info.percent, 2.5);
    assert.equal(info.prompt.estimate, true);
    assert.equal(info.prompt.sections[0].name, "plan_mode");
    assert.ok(info.prompt.sectionTokens > 0);

    await h.commands.get("safe-compact-info").handler("", h.ctx);
    assert.match(h.notices.at(-1).title, /prompt ≈ .*plan_mode \d+/);
  } finally {
    h.cleanup();
  }
});

test("view_context before any request says the sections are not seen yet, and starts no request", async () => {
  let asked = 0;
  const h = wiring(async () => {
    asked++;
    throw new Error("must not ask");
  });
  try {
    const out = await h.tools.get("view_context").execute("id", {}, undefined, undefined, h.ctx);
    const info = JSON.parse(out.content[0].text);
    assert.equal(info.prompt.sections, null);
    await h.commands.get("safe-compact-info").handler("", h.ctx);
    assert.match(h.notices.at(-1).title, /prompt sections: not seen yet/);
    assert.equal(asked, 0);
  } finally {
    h.cleanup();
  }
});

test("projectBranchEntries projects raw branch entries from the latest compaction onward", () => {
  const branch = [
    { id: "e0", type: "message", message: user("old") },
    { id: "e1", type: "message", message: user("kept-before-compaction") },
    { id: "c1", type: "compaction", firstKeptEntryId: "e1", summary: "PRIOR SUMMARY" },
    { id: "e2", type: "message", message: assistant("after-compaction") },
    { id: "m1", type: "custom", customType: "note" },
  ];
  const projected = projectBranchEntries(branch);
  assert.deepEqual(
    projected.map((entry) => entry.sourceEntry.id),
    ["c1", "e1", "e2", "m1"],
  );
  assert.equal(projected[0].messages[0].role, "compactionSummary");
  assert.equal(projected[1].messages[0].content, "kept-before-compaction");
  assert.deepEqual(projected[3].messages, []);
});

test("/safe-compact-plan slices via keepRecentTokens, shows and clears status, and offers apply confirmation", async () => {
  const h = wiring();
  try {
    const statuses = [];
    const edited = [];
    let confirmAnswer = false;
    let confirmCalls = 0;
    const branch = Array.from({ length: 30 }, (_, i) => {
      let text = `work ${i} ${"x".repeat(5700)}`;
      if (i === 0) text = `GOALMARK fix the retry logic ${"x".repeat(5700)}`;
      else if (i === 29) text = `TAIL_ONLY_MARKER newest message ${"x".repeat(5700)}`;
      return { id: `b${i}`, type: "message", message: user(text) };
    });
    h.ctx.sessionManager = { getBranch: () => branch };
    h.ctx.ui = {
      ...h.ctx.ui,
      setStatus: (id, text) => statuses.push({ id, text }),
      editor: async (title, content) => {
        edited.push({ title, content });
        return undefined;
      },
      confirm: async () => {
        confirmCalls++;
        return confirmAnswer;
      },
    };

    await h.commands.get("safe-compact-plan").handler("", h.ctx);
    assert.deepEqual(statuses, [
      { id: "safe-compact-plan", text: "safe-compact: building plan..." },
      { id: "safe-compact-plan", text: undefined },
    ]);
    assert.ok(h.notices.some((n) => /building dry-run plan/.test(n.title)));
    assert.equal(edited.length, 1);
    assert.match(edited[0].content, /GOALMARK fix the retry logic/);
    assert.doesNotMatch(
      edited[0].content,
      /TAIL_ONLY_MARKER/,
      "recent tail kept by keepRecentTokens is excluded from the preview",
    );
    assert.equal(confirmCalls, 1);
    assert.equal(h.ctx.compacted, false);

    confirmAnswer = true;
    await h.commands.get("safe-compact-plan").handler("", h.ctx);
    assert.equal(confirmCalls, 2);
    assert.equal(h.ctx.compacted, true);
  } finally {
    h.cleanup();
  }
});

test("/safe-compact-plan notifies and skips Jev when there is nothing worth compacting", async () => {
  let asked = 0;
  const h = wiring(async () => {
    asked++;
    throw new Error("must not ask");
  });
  try {
    h.ctx.sessionManager = {
      getBranch: () => [{ id: "b0", type: "message", message: user("hi") }],
    };
    await h.commands.get("safe-compact-plan").handler("", h.ctx);
    assert.equal(asked, 0);
    assert.match(h.notices.at(-1).title, /nothing worth compacting yet/);
  } finally {
    h.cleanup();
  }
});

test("/safe-compact-plan clears status in finally when composeHandoff throws", async () => {
  const h = wiring(async () => {
    throw new Error("TypeSafe offline");
  });
  try {
    const statuses = [];
    const branch = Array.from({ length: 30 }, (_, i) => ({
      id: `b${i}`,
      type: "message",
      message: user(`work ${i} ${"x".repeat(5700)}`),
    }));
    h.ctx.sessionManager = { getBranch: () => branch };
    h.ctx.ui = {
      ...h.ctx.ui,
      setStatus: (id, text) => statuses.push({ id, text }),
    };
    await h.commands.get("safe-compact-plan").handler("", h.ctx);
    assert.deepEqual(statuses, [
      { id: "safe-compact-plan", text: "safe-compact: building plan..." },
      { id: "safe-compact-plan", text: undefined },
    ]);
    assert.equal(h.notices.at(-1).level, "error");
    assert.match(h.notices.at(-1).title, /safe-compact plan failed: TypeSafe offline/);
  } finally {
    h.cleanup();
  }
});
