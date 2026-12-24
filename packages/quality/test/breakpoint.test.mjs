import assert from "node:assert/strict";

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askSystemOne } from "../../../shared/systemone.mjs";
import { bindSystemOne } from "../../../shared/systemone-session.mjs";
import { test } from "node:test";

import {
  createBreakpointState,
  evaluateBreakpoint,
  noteToolResult,
  startUserTurn,
} from "../breakpoint.mjs";

const ON = { PI_QUALITY_BREAKPOINT: "1" };

const noul = (value) => ({ type: "noul", noul: value });

/** A Jev stand-in answering the moment check; records every request. */
function jev(values = { mid_flight: 0.1, completed: 0.9, debugging: 0.1 }) {
  const calls = [];
  const ask = async (request) => {
    calls.push(request);
    return {
      model: "jev-1.16.0",
      answers: Object.fromEntries(Object.entries(values).map(([id, v]) => [id, noul(v)])),
    };
  };
  return { ask, calls };
}

/** Tree fingerprints in order: first is the baseline at input, later ones at agent_end. */
function trees(...fingerprints) {
  let index = 0;
  return async () => ({ fingerprint: fingerprints[Math.min(index++, fingerprints.length - 1)] });
}

const done = [{ role: "assistant", content: "Done: added the parser.", stopReason: "stop" }];

async function turn(state, options = {}) {
  return evaluateBreakpoint(state, { messages: done, env: ON, ...options });
}

test("off by default: no Jev call and no suggestion", async () => {
  const state = createBreakpointState();
  const snapshot = trees("a", "b");
  await startUserTurn(state, snapshot);
  const { ask, calls } = jev();
  const result = await evaluateBreakpoint(state, { messages: done, snapshot, ask, env: {} });
  assert.equal(result.suggest, false);
  assert.equal(result.reason, "off");
  assert.equal(calls.length, 0);
});

test("PI_QUALITY_BREAKPOINT uses the standardized opt-in parser (1/true/on/yes)", async () => {
  for (const value of ["0", "off", "false", "no", "maybe", ""]) {
    const state = createBreakpointState();
    const snapshot = trees("a", "b");
    await startUserTurn(state, snapshot);
    const { ask, calls } = jev();
    await evaluateBreakpoint(state, {
      messages: done,
      snapshot,
      ask,
      env: { PI_QUALITY_BREAKPOINT: value },
    });
    assert.equal(calls.length, 0, value);
  }
  for (const value of ["1", "true", "on", "yes"]) {
    const state = createBreakpointState();
    const snapshot = trees("a", "b");
    await startUserTurn(state, snapshot);
    const { ask, calls } = jev();
    await evaluateBreakpoint(state, {
      messages: done,
      snapshot,
      ask,
      env: { PI_QUALITY_BREAKPOINT: value },
    });
    assert.equal(calls.length, 1, value);
  }
});

test("no code change in the turn means no Jev call", async () => {
  const state = createBreakpointState();
  const snapshot = trees("same", "same");
  await startUserTurn(state, snapshot);
  const { ask, calls } = jev();
  const result = await turn(state, { snapshot, ask });
  assert.equal(result.suggest, false);
  assert.equal(result.reason, "no-code-change");
  assert.equal(calls.length, 0);
});

test("a changed tree above the threshold suggests once, with one Jev request tagged for the ledger", async () => {
  const state = createBreakpointState();
  const snapshot = trees("a", "b");
  await startUserTurn(state, snapshot);
  const { ask, calls } = jev();
  const result = await turn(state, { snapshot, ask });
  assert.equal(result.suggest, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].feature, "quality-breakpoint");
  assert.equal(calls[0].failurePolicy, "fail-open");
  assert.deepEqual(Object.keys(calls[0].questions).sort(), [
    "completed",
    "debugging",
    "mid_flight",
  ]);
  assert.match(calls[0].state.recent_activity, /Done: added the parser\./);
});

test("a second agent_end in the same user turn is not judged again", async () => {
  const state = createBreakpointState();
  const snapshot = trees("a", "b", "c");
  await startUserTurn(state, snapshot);
  const { ask, calls } = jev();
  assert.equal((await turn(state, { snapshot, ask })).suggest, true);
  assert.equal((await turn(state, { snapshot, ask })).reason, "already-judged");
  assert.equal(calls.length, 1);
});

test("below the completed threshold: no suggestion", async () => {
  const state = createBreakpointState();
  const snapshot = trees("a", "b");
  await startUserTurn(state, snapshot);
  const { ask } = jev({ mid_flight: 0.1, completed: 0.3, debugging: 0.1 });
  const result = await turn(state, { snapshot, ask });
  assert.equal(result.suggest, false);
  assert.equal(result.reason, "not-breakpoint");
});

test("mid-flight or debugging work is not a breakpoint even when completed is high", async () => {
  for (const values of [
    { mid_flight: 0.9, completed: 0.9, debugging: 0.1 },
    { mid_flight: 0.1, completed: 0.9, debugging: 0.9 },
  ]) {
    const state = createBreakpointState();
    const snapshot = trees("a", "b");
    await startUserTurn(state, snapshot);
    const result = await turn(state, { snapshot, ask: jev(values).ask });
    assert.equal(result.suggest, false, JSON.stringify(values));
    assert.equal(result.reason, "not-breakpoint");
  }
});

test("the threshold is configurable", async () => {
  const state = createBreakpointState();
  const snapshot = trees("a", "b");
  await startUserTurn(state, snapshot);
  const result = await turn(state, {
    snapshot,
    ask: jev({ mid_flight: 0.1, completed: 0.6, debugging: 0.1 }).ask,
    env: { ...ON, PI_QUALITY_BREAKPOINT_THRESHOLD: "0.8" },
  });
  assert.equal(result.suggest, false);
});

test("cooldown holds for the configured number of finished user turns", async () => {
  const state = createBreakpointState();
  const env = { ...ON, PI_QUALITY_BREAKPOINT_COOLDOWN: "2" };
  const { ask, calls } = jev();
  const results = [];
  for (let i = 0; i < 4; i++) {
    const snapshot = trees(`before${i}`, `after${i}`);
    await startUserTurn(state, snapshot);
    results.push((await turn(state, { snapshot, ask, env })).reason);
  }
  assert.deepEqual(results, ["breakpoint", "cooldown", "breakpoint", "cooldown"]);
  assert.equal(calls.length, 2);
});

test("Jev failures fail open: no suggestion, no throw", async () => {
  for (const message of [
    "TYPESAFE_API_KEY is not set",
    "TypeSafe request timed out after 8000ms",
    "TypeSafe request failed with status 500",
  ]) {
    const state = createBreakpointState();
    const snapshot = trees("a", "b");
    await startUserTurn(state, snapshot);
    const ask = async () => {
      throw new Error(message);
    };
    const result = await turn(state, { snapshot, ask });
    assert.equal(result.suggest, false, message);
    assert.equal(result.reason, "unavailable", message);
  }
});

test("an aborted or errored run is not judged", async () => {
  for (const stopReason of ["aborted", "error"]) {
    const state = createBreakpointState();
    const snapshot = trees("a", "b");
    await startUserTurn(state, snapshot);
    const { ask, calls } = jev();
    const result = await turn(state, {
      snapshot,
      ask,
      messages: [{ role: "assistant", content: "x", stopReason }],
    });
    assert.equal(result.suggest, false);
    assert.equal(calls.length, 0);
  }
});

test("without a tree fingerprint, a successful edit or write in the turn counts as a code change", async () => {
  const none = async () => null;
  const unchanged = createBreakpointState();
  await startUserTurn(unchanged, none);
  const a = jev();
  assert.equal((await turn(unchanged, { snapshot: none, ask: a.ask })).reason, "no-code-change");

  const edited = createBreakpointState();
  await startUserTurn(edited, none);
  noteToolResult(edited, { toolName: "edit", isError: false });
  const b = jev();
  assert.equal((await turn(edited, { snapshot: none, ask: b.ask })).suggest, true);

  const failedEdit = createBreakpointState();
  await startUserTurn(failedEdit, none);
  noteToolResult(failedEdit, { toolName: "write", isError: true });
  assert.equal(
    (await turn(failedEdit, { snapshot: none, ask: jev().ask })).reason,
    "no-code-change",
  );
});

test("the breakpoint call writes a jev-decision ledger entry through the shared helper", async () => {
  const entries = [];
  const handlers = new Map();
  const pi = {
    appendEntry: (customType, data) => entries.push({ customType, data }),
    on: (event, handler) => handlers.set(event, handler),
  };
  bindSystemOne(pi, "quality-breakpoint");
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const body = {
      model: "jev-1.16.0",
      answers: {
        mid_flight: noul(0.1),
        completed: noul(0.9),
        debugging: noul(0.1),
      },
      usage: { input_tokens: 300, output_tokens: 10 },
    };
    return {
      ok: true,
      status: 200,
      clone: () => ({ json: async () => body, text: async () => JSON.stringify(body) }),
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const state = createBreakpointState();
  const snapshot = trees("a", "b");
  await startUserTurn(state, snapshot);
  pi.on("agent_end", () =>
    evaluateBreakpoint(state, {
      messages: done,
      snapshot,
      env: { ...ON, TYPESAFE_API_KEY: "ts-test-key" },
      ask: (request) =>
        askSystemOne({ ...request, env: { TYPESAFE_API_KEY: "ts-test-key" }, fetchImpl }),
    }),
  );
  const result = await handlers.get("agent_end")({}, {});
  assert.equal(result.suggest, true);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].model, "jev-1.16.0");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].customType, "jev-decision");
  assert.equal(entries[0].data.feature, "quality-breakpoint");
  assert.equal(entries[0].data.outcome, "ok");
  assert.deepEqual(entries[0].data.questions.map((q) => q.id).sort(), [
    "completed",
    "debugging",
    "mid_flight",
  ]);
});

test("a missing TypeSafe key fails open and is recorded as a failed ledger entry", async () => {
  const entries = [];
  const handlers = new Map();
  const pi = {
    appendEntry: (customType, data) => entries.push({ customType, data }),
    on: (event, handler) => handlers.set(event, handler),
  };
  bindSystemOne(pi, "quality-breakpoint");
  const state = createBreakpointState();
  const snapshot = trees("a", "b");
  await startUserTurn(state, snapshot);
  pi.on("agent_end", () =>
    evaluateBreakpoint(state, {
      messages: done,
      snapshot,
      env: ON,
      ask: (request) =>
        askSystemOne({
          ...request,
          env: { LORE_CONFIG: join(tmpdir(), randomUUID(), "absent.json") },
        }),
    }),
  );
  const result = await handlers.get("agent_end")({}, {});
  assert.equal(result.suggest, false);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].data.feature, "quality-breakpoint");
  assert.notEqual(entries[0].data.outcome, "ok");
});
