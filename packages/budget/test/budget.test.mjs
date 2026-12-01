import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import piBudgetExtension from "../index.ts";
import {
  BUDGET_CHOICES,
  CHOICE_BUMP,
  CHOICE_BYPASS,
  applyBudgetCaps,
  bumpBudget,
  bypassBudgetForRun,
  checkBudget,
  createBudgetState,
  disableBudget,
  formatBudgetReport,
  formatBudgetStatus,
  parseBudgetArgs,
  recordMessageEnd,
  recordTurnEnd,
  resetRun,
  resetSession,
} from "../budget.mjs";

const ENV_KEYS = ["PI_BUDGET_MAX_TURNS", "PI_BUDGET_MAX_COST", "PI_BUDGET_MAX_TOKENS"];
const ENV_BACKUP = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (ENV_BACKUP[key] === undefined) delete process.env[key];
    else process.env[key] = ENV_BACKUP[key];
  }
});

function createHarness({ hasUI = true, selectImpl, branch = [] } = {}) {
  const handlers = new Map();
  const commands = new Map();
  const notifications = [];
  const statuses = [];

  const pi = {
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
  };

  piBudgetExtension(pi);

  const ctx = {
    hasUI,
    sessionManager: {
      getBranch: () => branch,
    },
    ui: {
      notify(title, level) {
        notifications.push({ title, level });
      },
      setStatus(id, text) {
        statuses.push({ id, text });
      },
      select: selectImpl,
    },
  };

  async function emit(eventName, event = {}) {
    const list = handlers.get(eventName) ?? [];
    let last;
    for (const fn of list) {
      last = await fn(event, ctx);
    }
    return last;
  }

  async function runCommand(args = "") {
    const cmd = commands.get("budget");
    assert.ok(cmd, "budget command should be registered");
    await cmd.handler(args, ctx);
  }

  return { ctx, emit, runCommand, notifications, statuses };
}

test("createBudgetState is off by default and parses valid env vars", () => {
  const off = createBudgetState({});
  assert.deepEqual(off.caps, { maxTurns: null, maxCost: null, maxTokens: null });
  assert.deepEqual(checkBudget(off), { exceeded: false });
  assert.equal(formatBudgetStatus(off), undefined);

  const configured = createBudgetState({
    PI_BUDGET_MAX_TURNS: "8",
    PI_BUDGET_MAX_COST: "$1.25",
    PI_BUDGET_MAX_TOKENS: "50000",
  });
  assert.deepEqual(configured.caps, { maxTurns: 8, maxCost: 1.25, maxTokens: 50000 });
  assert.equal(formatBudgetStatus(configured), "budget: 0/8t · 0/50k tok · $0.00/$1.25");

  const invalid = createBudgetState({
    PI_BUDGET_MAX_TURNS: "2.5",
    PI_BUDGET_MAX_COST: "-1",
    PI_BUDGET_MAX_TOKENS: "nope",
  });
  assert.deepEqual(invalid.caps, { maxTurns: null, maxCost: null, maxTokens: null });
});

test("parseBudgetArgs handles status, off, reset, help, flags, and errors", () => {
  assert.deepEqual(parseBudgetArgs(""), { kind: "status" });
  assert.deepEqual(parseBudgetArgs("status"), { kind: "status" });
  assert.deepEqual(parseBudgetArgs("off"), { kind: "off" });
  assert.deepEqual(parseBudgetArgs("reset"), { kind: "reset" });
  assert.deepEqual(parseBudgetArgs("--help"), { kind: "help" });

  assert.deepEqual(parseBudgetArgs("--max-turns 10 --max-cost=$0.75 --max-tokens 120000"), {
    kind: "set",
    caps: { maxTurns: 10, maxCost: 0.75, maxTokens: 120000 },
  });

  assert.deepEqual(parseBudgetArgs("--max-turns off --max-cost none"), {
    kind: "set",
    caps: { maxTurns: null, maxCost: null },
  });

  assert.equal(parseBudgetArgs("--max-turns 0").kind, "error");
  assert.equal(parseBudgetArgs("--max-turns 3.5").kind, "error");
  assert.equal(parseBudgetArgs("--max-cost -0.5").kind, "error");
  assert.equal(parseBudgetArgs("--max-tokens abc").kind, "error");
  assert.equal(parseBudgetArgs("--max-turns").kind, "error");
  assert.equal(parseBudgetArgs("--unknown 1").kind, "error");
});

test("checkBudget detects turn, token, and cost caps and supports bump and bypass", () => {
  const state = createBudgetState({
    PI_BUDGET_MAX_TURNS: "3",
    PI_BUDGET_MAX_TOKENS: "1000",
    PI_BUDGET_MAX_COST: "0.50",
  });

  state.run.turns = 3;
  const turnCheck = checkBudget(state);
  assert.equal(turnCheck.exceeded, true);
  assert.equal(turnCheck.kind, "turns");
  assert.equal(turnCheck.current, 3);
  assert.equal(turnCheck.limit, 3);
  assert.match(turnCheck.summary, /3\/3 turns/);

  const bumpedTurns = bumpBudget(state, "turns");
  assert.equal(bumpedTurns, 5);
  assert.equal(state.caps.maxTurns, 3);
  assert.equal(state.runCaps.maxTurns, 5);
  assert.deepEqual(checkBudget(state), { exceeded: false });

  state.run.tokens = 2000;
  const tokenCheck = checkBudget(state);
  assert.equal(tokenCheck.exceeded, true);
  assert.equal(tokenCheck.kind, "tokens");
  const bumpedTokens = bumpBudget(state, "tokens");
  assert.equal(bumpedTokens, 3000);
  assert.deepEqual(checkBudget(state), { exceeded: false });

  state.run.cost = 0.5;
  const costCheck = checkBudget(state);
  assert.equal(costCheck.exceeded, true);
  assert.equal(costCheck.kind, "cost");
  const bumpedCost = bumpBudget(state, "cost");
  assert.equal(bumpedCost, 0.75);
  assert.deepEqual(checkBudget(state), { exceeded: false });

  state.run.cost = 1.0;
  assert.equal(checkBudget(state).exceeded, true);
  bypassBudgetForRun(state);
  assert.deepEqual(checkBudget(state), { exceeded: false });
  assert.equal(formatBudgetStatus(state), "budget: bypassed (this run)");

  resetRun(state);
  assert.deepEqual(state.run, { turns: 0, tokens: 0, cost: 0 });
  assert.deepEqual(state.runCaps, { maxTurns: 3, maxTokens: 1000, maxCost: 0.5 });
  assert.equal(state.bypassedForRun, false);
});

test("usage accounting avoids double-counting across message_end, turn_end, and branch entries", () => {
  const state = createBudgetState({});
  const branch = [];

  const assistantMsg = {
    role: "assistant",
    usage: { input: 200, output: 50, cacheRead: 100, cacheWrite: 50, cost: { total: 0.04 } },
  };
  branch.push({ type: "message", message: assistantMsg });

  assert.equal(recordMessageEnd(state, { message: assistantMsg }), true);
  recordTurnEnd(state, { message: assistantMsg }, branch);
  assert.deepEqual(state.run, { turns: 1, tokens: 400, cost: 0.04 });
  assert.deepEqual(state.session, { turns: 1, tokens: 400, cost: 0.04 });

  // Turn 2: no message_end, usage only present in branch entry
  branch.push({
    type: "message",
    message: {
      role: "assistant",
      usage: { totalTokens: 600, cost: 0.06 },
    },
  });
  recordTurnEnd(state, {}, branch);
  assert.equal(state.run.turns, 2);
  assert.equal(state.run.tokens, 1000);
  assert.ok(Math.abs(state.run.cost - 0.1) < 1e-9);

  // Turn 3: invalid/negative fields ignored safely
  recordTurnEnd(
    state,
    {
      message: { role: "assistant", usage: { input: -5, output: Number.NaN, cost: { total: -1 } } },
    },
    branch,
  );
  assert.equal(state.run.turns, 3);
  assert.equal(state.run.tokens, 1000);
  assert.ok(Math.abs(state.run.cost - 0.1) < 1e-9);

  // Session reset seeds session totals from branch and clears run counters
  resetSession(state, branch);
  assert.deepEqual(state.run, { turns: 0, tokens: 0, cost: 0 });
  assert.equal(state.session.turns, 2);
  assert.equal(state.session.tokens, 1000);
  assert.ok(Math.abs(state.session.cost - 0.1) < 1e-9);
});

test("applyBudgetCaps merges caps and disableBudget clears all caps", () => {
  const state = createBudgetState({});
  applyBudgetCaps(state, { maxTurns: 5 });
  applyBudgetCaps(state, { maxCost: 0.25 });
  assert.deepEqual(state.caps, { maxTurns: 5, maxCost: 0.25, maxTokens: null });
  assert.match(formatBudgetReport(state), /Budget: active/);

  disableBudget(state);
  assert.deepEqual(state.caps, { maxTurns: null, maxCost: null, maxTokens: null });
  assert.match(formatBudgetReport(state), /Budget: off/);
});

test("extension is off by default and adds zero friction", async () => {
  let selectCalls = 0;
  const { emit, statuses } = createHarness({
    hasUI: true,
    selectImpl: async () => {
      selectCalls += 1;
      return CHOICE_BUMP;
    },
  });

  await emit("session_start");
  await emit("turn_end", {
    message: { role: "assistant", usage: { totalTokens: 50000, cost: 2 } },
  });
  const result = await emit("tool_call", { toolName: "bash" });
  assert.equal(result, undefined);
  assert.equal(selectCalls, 0);
  assert.equal(statuses.at(-1)?.text, undefined);
});

test("extension pauses with serialized dialog on tool_call and handles bump, bypass, and stop", async () => {
  process.env.PI_BUDGET_MAX_TURNS = "1";
  let activeDialogs = 0;
  let maxConcurrent = 0;
  let dialogCount = 0;
  let nextChoice = CHOICE_BUMP;

  const { emit, statuses } = createHarness({
    hasUI: true,
    selectImpl: async (_title, choices) => {
      assert.deepEqual(choices, BUDGET_CHOICES);
      assert.equal(choices[2], "Stop here");
      dialogCount += 1;
      activeDialogs += 1;
      maxConcurrent = Math.max(maxConcurrent, activeDialogs);
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeDialogs -= 1;
      return nextChoice;
    },
  });

  await emit("turn_end", {
    message: { role: "assistant", usage: { totalTokens: 100, cost: 0.01 } },
  });
  assert.equal(statuses.at(-1)?.text, "budget: 1/1t");

  // Two concurrent tool calls hit the cap simultaneously: serialized queue runs
  // the dialog once; the second call sees the bumped cap and passes without prompting.
  const [r1, r2] = await Promise.all([
    emit("tool_call", { toolName: "read" }),
    emit("tool_call", { toolName: "grep" }),
  ]);
  assert.equal(r1, undefined);
  assert.equal(r2, undefined);
  assert.equal(dialogCount, 1);
  assert.equal(maxConcurrent, 1);
  assert.equal(statuses.at(-1)?.text, "budget: 1/2t");

  // Next turn reaches the bumped cap (2/2): user chooses Stop here.
  await emit("turn_end", {});
  nextChoice = "Stop here";
  const stopped = await emit("tool_call", { toolName: "bash" });
  assert.equal(stopped?.block, true);
  assert.match(stopped?.reason ?? "", /Turn budget reached \(2\/2 turns\)/);

  // Next tool call still over cap: user chooses bypass for this run.
  nextChoice = CHOICE_BYPASS;
  const bypassed = await emit("tool_call", { toolName: "bash" });
  assert.equal(bypassed, undefined);
  assert.equal(statuses.at(-1)?.text, "budget: bypassed (this run)");

  // Further tool calls in this run do not prompt.
  const beforeCount = dialogCount;
  assert.equal(await emit("tool_call", { toolName: "write" }), undefined);
  assert.equal(dialogCount, beforeCount);

  // New user input resets run counters, restores base cap (1), and clears bypass.
  await emit("input");
  assert.equal(statuses.at(-1)?.text, "budget: 0/1t");
  await emit("turn_end", {});
  nextChoice = "Stop here";
  const afterReset = await emit("tool_call", { toolName: "bash" });
  assert.equal(afterReset?.block, true);
  assert.match(afterReset?.reason ?? "", /1\/1 turns/);
});

test("extension blocks with clear reason in non-UI mode", async () => {
  process.env.PI_BUDGET_MAX_COST = "0.10";
  const { emit, notifications } = createHarness({ hasUI: false });

  await emit("turn_end", {
    message: { role: "assistant", usage: { input: 1000, output: 200, cost: { total: 0.12 } } },
  });
  const result = await emit("tool_call", { toolName: "bash" });
  assert.equal(result?.block, true);
  assert.match(result?.reason ?? "", /Cost budget reached/);
  assert.match(result?.reason ?? "", /no interactive UI/);
  assert.equal(notifications.at(-1)?.level, "warning");
});

test("/budget command sets caps, reports status, resets counters, and disables caps", async () => {
  const { emit, runCommand, notifications, statuses } = createHarness({ hasUI: false });

  await runCommand("--max-turns 2 --max-tokens 5000");
  assert.equal(statuses.at(-1)?.text, "budget: 0/2t · 0/5k tok");
  assert.match(notifications.at(-1)?.title ?? "", /turns=2/);

  await emit("turn_end", { message: { role: "assistant", usage: { totalTokens: 6000 } } });
  const blocked = await emit("tool_call", { toolName: "bash" });
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /Token budget reached/);

  await runCommand("reset");
  assert.equal(statuses.at(-1)?.text, "budget: 0/2t · 0/5k tok");
  assert.equal(await emit("tool_call", { toolName: "bash" }), undefined);

  await runCommand("status");
  assert.match(notifications.at(-1)?.title ?? "", /This run: 0 turns/);
  assert.match(notifications.at(-1)?.title ?? "", /Session: 1 turns/);

  await runCommand("off");
  assert.equal(statuses.at(-1)?.text, undefined);
  await emit("turn_end", { message: { role: "assistant", usage: { totalTokens: 99999 } } });
  assert.equal(await emit("tool_call", { toolName: "bash" }), undefined);
});
