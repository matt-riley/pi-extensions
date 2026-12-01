import { test } from "node:test";
import assert from "node:assert/strict";
import { clearTaskState, setTaskState } from "../../../shared/task-state.mjs";
import safeCompact from "../index.ts";
import { buildBoundaryCompaction, composeHandoff } from "../plan.mjs";

const noul = (value) => ({ type: "noul", noul: value });

function fakeAsk() {
  return async ({ questions }) => {
    const answers = {};
    if ("disposition" in questions) {
      Object.assign(answers, {
        load_bearing: noul(0.3),
        user_constraint: noul(0.02),
        decision: noul(0.05),
        unresolved: noul(0.02),
        recoverable: noul(0.1),
        disposition: { type: "choice", choice: "excerpt", confidence: 0.9 },
      });
    } else if ("rating" in questions) {
      answers.rating = noul(0.8);
    } else if ("faithful" in questions) {
      answers.faithful = noul(0.95);
    } else if ("covered" in questions) {
      answers.covered = noul(0.95);
    }
    return { answers };
  };
}

const user = (text) => ({ role: "user", content: text });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }] });

test("composeHandoff includes active task state hint and omits it when empty", async (t) => {
  t.after(() => clearTaskState());

  clearTaskState();
  const withoutState = await composeHandoff({
    messages: [user("Implement the feature"), assistant("Working on step 1.")],
    tokensBefore: 100000,
    ask: fakeAsk(),
  });
  assert.ok(withoutState);
  assert.doesNotMatch(withoutState.summary, /## Active task state/);

  setTaskState({
    planPath: "/repo/.pi/PLAN.md",
    planApproved: true,
    planMode: false,
    objective: "Implement task-state handoff",
  });
  const withState = await composeHandoff({
    messages: [user("Implement the feature"), assistant("Working on step 1.")],
    tokensBefore: 100000,
    ask: fakeAsk(),
  });
  assert.ok(withState);
  assert.match(withState.summary, /## Active task state/);
  assert.match(withState.summary, /\/repo\/\.pi\/PLAN\.md/);
  assert.match(withState.summary, /approved/);
  assert.match(withState.summary, /Objective: Implement task-state handoff/);
});

test("buildBoundaryCompaction carries active plan state into inline handoffs", async (t) => {
  t.after(() => clearTaskState());
  clearTaskState();
  setTaskState({
    planPath: "/repo/.pi/PLAN.md",
    planApproved: false,
    planMode: true,
  });

  const filler = "alpha beta gamma delta ".repeat(600);
  const entries = [
    { sourceEntry: { id: "e1", type: "message" }, messages: [user(`Plan the work\n${filler}`)] },
    {
      sourceEntry: { id: "e2", type: "message" },
      messages: [assistant(`Investigating\n${filler}`)],
    },
    { sourceEntry: { id: "e3", type: "message" }, messages: [user("Keep going")] },
  ];

  const draft = await buildBoundaryCompaction({
    entries,
    keepRecentTokens: 100,
    ask: fakeAsk(),
  });
  assert.ok(draft);
  assert.match(draft.summary, /## Active task state/);
  assert.match(draft.summary, /Plan mode: active/);
  assert.match(draft.summary, /\/repo\/\.pi\/PLAN\.md/);
});

test("session_before_compact reads shared task state into the verified compaction summary", async (t) => {
  t.after(() => clearTaskState());
  clearTaskState();
  setTaskState({
    planPath: "/repo/.pi/PLAN.md",
    planApproved: true,
    planMode: false,
  });

  const handlers = new Map();
  const pi = {
    registerFlag() {},
    registerTool() {},
    registerCommand() {},
    on(name, fn) {
      handlers.set(name, fn);
    },
  };
  safeCompact(pi, { ask: fakeAsk() });

  const beforeCompact = handlers.get("session_before_compact");
  const outcome = await beforeCompact(
    {
      preparation: {
        messagesToSummarize: [user("Implement .pi/PLAN.md"), assistant("Completed step 1.")],
        turnPrefixMessages: [],
        firstKeptEntryId: "k1",
        tokensBefore: 100000,
        fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      },
      branchEntries: [],
    },
    { ui: { notify() {} }, sessionManager: { getBranch: () => [] } },
  );

  assert.ok(outcome?.compaction?.summary);
  assert.match(outcome.compaction.summary, /## Active task state/);
  assert.match(outcome.compaction.summary, /\/repo\/\.pi\/PLAN\.md/);
  assert.match(outcome.compaction.summary, /approved/);
});
