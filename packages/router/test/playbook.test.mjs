// Playbooks: the task-type judgement, the files it selects, and the
// before_agent_start wiring — one judgement per task, nothing injected when
// the judge is unsure or unavailable, and route() reusing the same call.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import piRouterExtension from "../index.ts";
import {
  approvesWork,
  buildTaskTypeQuestion,
  JUDGED_TYPES,
  loadPlaybook,
  localTaskType,
  NO_PLAYBOOK,
  PLAYBOOK_TYPES,
  taskTypeFromAnswer,
} from "../playbook.mjs";

const SAVED = {
  PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
  PI_ROUTER_PLAYBOOKS: process.env.PI_ROUTER_PLAYBOOKS,
  PI_ROUTER_PRESENTATION: process.env.PI_ROUTER_PRESENTATION,
  PI_ROUTER: process.env.PI_ROUTER,
  PI_ROUTER_SHARE: process.env.PI_ROUTER_SHARE,
};
const tempDirs = [];

beforeEach(() => {
  for (const key of Object.keys(SAVED)) delete process.env[key];
});

after(() => {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const choice = (value, p) => ({
  type: "choice",
  choice: value,
  ...(p === undefined ? {} : { probabilities: { [value]: p } }),
});

test("every playbook type has a short file", () => {
  for (const type of PLAYBOOK_TYPES) {
    const text = loadPlaybook(type);
    assert.ok(text, `${type}.md is missing or empty`);
    const steps = text.split("\n").filter((line) => /^\d+\. /.test(line));
    assert.ok(steps.length >= 5 && steps.length <= 8, `${type} has ${steps.length} steps`);
  }
  assert.equal(loadPlaybook(NO_PLAYBOOK), null);
  assert.equal(loadPlaybook("../../package"), null);
});

test("the judgment chooses only judged types; pin-only types are refused", () => {
  assert.equal(taskTypeFromAnswer(choice("perf", 0.9)), "perf");
  for (const type of PLAYBOOK_TYPES.filter((t) => !JUDGED_TYPES.includes(t)))
    assert.equal(taskTypeFromAnswer(choice(type, 0.9)), NO_PLAYBOOK, type);
  assert.deepEqual(
    Object.keys(buildTaskTypeQuestion().criteria).sort(),
    [...JUDGED_TYPES, NO_PLAYBOOK].sort(),
  );
});

test("every playbook opens with the todo-list line and stays under about 1 KB", () => {
  for (const type of PLAYBOOK_TYPES) {
    const text = loadPlaybook(type);
    assert.match(
      text,
      /\n\nCopy these steps into your todo list before task-specific items; a step you skip stays with `skip: <reason>`\.\n/,
      type,
    );
    assert.ok(Buffer.byteLength(text) <= 1100, `${type} is ${Buffer.byteLength(text)} bytes`);
  }
});

test("the task type is the chosen option, or none when unsure or unknown", () => {
  assert.equal(taskTypeFromAnswer(choice("bug", 0.9)), "bug");
  assert.equal(taskTypeFromAnswer(choice("bug")), "bug");
  assert.equal(taskTypeFromAnswer(choice("bug", 0.3)), NO_PLAYBOOK);
  assert.equal(taskTypeFromAnswer(choice("deploy", 0.9)), NO_PLAYBOOK);
  assert.equal(taskTypeFromAnswer({ type: "score", score: 2 }), NO_PLAYBOOK);
  assert.equal(taskTypeFromAnswer(undefined), NO_PLAYBOOK);
});

const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text = "done") => ({ role: "assistant", content: [{ type: "text", text }] });
const LUNA = { provider: "openai-codex", id: "gpt-5.6-luna" };

function harness({ answers, fail = false, selected = null, mode, tools = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-playbook-"));
  tempDirs.push(dir);
  const handlers = {};
  const commands = {};
  const entries = [];
  const statuses = [];
  const asks = [];
  const notes = [];
  let sections;
  let virtualModel = null;
  let branch = [];
  const pi = {
    getActiveTools: () => tools,
    on: (name, fn) => {
      handlers[name] = fn;
    },
    registerCommand: (name, definition) => {
      commands[name] = definition;
    },
    appendEntry: (customType, data) => entries.push({ customType, data }),
    registerVirtualModel: (def) => {
      virtualModel = def;
    },
  };
  const ctx = {
    mode,
    cwd: dir,
    get model() {
      return selected;
    },
    modelRegistry: { getAvailable: () => [LUNA], find: () => LUNA, getModel: () => LUNA },
    sessionManager: { getBranch: () => branch },
    ui: {
      notify: (text, level) => notes.push({ text, level }),
      setStatus: (id, text) => statuses.push({ id, text }),
    },
  };
  piRouterExtension(pi, {
    configPath: path.join(dir, "router.json"),
    ask: async (input) => {
      asks.push(input);
      if (fail) throw new Error("no key");
      return { answers: await answers(input) };
    },
  });
  return {
    asks,
    presentation: () => sections?.router_presentation,
    command: (args) => commands.route.handler(args, ctx),
    playbook: (args) => commands.playbook.handler(args, ctx),
    sessionStart: () => handlers.session_start({}, ctx),
    notes,
    entries,
    statuses,
    setBranch: (messages) => {
      branch = messages.map((message) => ({ type: "message", message }));
    },
    // Resolves to the playbook section the handler left, or undefined.
    start: async (prompt, messageType = "user") => {
      const event = {
        messageType,
        prompt,
        systemPrompt: "BASE",
        systemPromptOptions: { sections: {} },
      };
      assert.equal(await handlers.before_agent_start(event, ctx), undefined);
      sections = event.systemPromptOptions.sections;
      return sections.router_playbook;
    },
    route: (prompt, messages) =>
      virtualModel.route({ reason: "user", thinkingLevel: "medium", messages }, ctx),
  };
}

test("a bug report gets the bug playbook in the system prompt", async () => {
  const h = harness({ answers: () => ({ task_type: choice("bug", 0.8) }) });
  const section = await h.start("the export command throws on empty input, fix it");
  assert.match(section, /^## Playbook: bug fix/);
  assert.deepEqual(Object.keys(h.asks[0].questions), ["task_type"]);
  assert.deepEqual(h.statuses.at(-1), { id: "playbook", text: "playbook: bug" });
  assert.equal(h.entries.at(-1).customType, "router-playbook");
});

test("PR monitoring can start after opening a PR without authorizing publication", async () => {
  const h = harness({
    mode: "tui",
    tools: ["present_response"],
    fail: true,
  });
  const opening = await h.start("open a PR");
  assert.match(opening, /Confirm explicit user authorization for each action and target/);
  assert.match(opening, /Opening a PR is not permission to merge\./);
  h.setBranch([user("open a PR"), assistant("Opened #42")]);
  const section = await h.start("Watch PR #42");
  assert.match(section, /^## Playbook: babysit a pull request/);
  assert.match(buildTaskTypeQuestion().criteria.babysit, /Not opening or reviewing a PR/);
  assert.match(
    section,
    /Do not commit, push, post replies or merge without explicit user authorization for the action and target\./,
  );
  assert.match(section, /`ready` is not permission to merge\./);
  assert.equal(taskTypeFromAnswer(choice("babysit", 0.3)), NO_PLAYBOOK);
  await h.playbook("perf");
  assert.match(await h.start("Babysit this PR"), /^## Playbook: performance/);
  assert.equal(h.asks.length, 0);
});

test("explicit PR actions preserve difficulty and defer compound requests to judgment", async () => {
  const h = harness({
    selected: { provider: "router", id: "auto" },
    mode: "tui",
    tools: ["present_response"],
    answers: () => ({ task_type: choice("feature", 0.9) }),
  });
  await h.start("Please create a pull request.");
  assert.deepEqual(Object.keys(h.asks[0].questions), ["difficulty"]);
  await h.start("Watch PR #42 and show a preview");
  assert.ok(h.asks.at(-1).questions.task_type);
  assert.ok(h.asks.at(-1).questions.presentation);
});

test("a fresh done acknowledgement does not select an autonomous playbook", async () => {
  const h = harness({
    mode: "tui",
    tools: ["present_response"],
    answers: () => ({ task_type: choice("autonomous", 0.99) }),
  });
  assert.equal(await h.start("Done!"), undefined);
  assert.equal(h.asks.length, 0);
});

test("agreeing to the work replaces the read-only investigation playbook", async () => {
  const first = "how could the compaction judge be improved, make no changes";
  const h = harness({ answers: () => ({ task_type: choice("investigation", 0.9) }) });
  assert.match(await h.start(first), /1\. Read-only\. No edits unless asked\./);
  h.setBranch([user(first), assistant("Two fixes would help. Shall I make them?")]);
  const next = await h.start("OK make the changes please");
  assert.match(next, /^## Playbook: carry out the agreed work/);
  assert.doesNotMatch(next, /Read-only\. No edits/);
  assert.match(next, /Agreement to edit is not permission to commit, push, publish or merge\./);
  assert.equal(h.asks.length, 1, "the switch is read from the reply, not judged");
  assert.equal(h.entries.at(-1).data.type, "implement");
});

test("agreement leaves other playbooks and pins alone", async () => {
  const first = "refactor the session parser so the three readers share one tokenizer";
  const h = harness({ answers: () => ({ task_type: choice("refactor", 0.9) }) });
  await h.start(first);
  h.setBranch([user(first), assistant("Shall I continue?")]);
  assert.match(await h.start("yes please"), /## Playbook: refactor/);
  await h.playbook("investigation");
  assert.match(await h.start("do it"), /## Playbook: investigation/);
});

// The replies are ones typed in real sessions.
test("approvesWork tells go-aheads from questions, limits and new work", () => {
  for (const reply of [
    "OK make the changes please",
    "Make those fixes please",
    "Make the change please",
    "OK fix 1 please",
    "Yes add that",
    "Do A please for real, and B as a trial",
    "Yeah fix them all",
    "I agree",
    "Yes please",
    "Make the changes and create the PR",
    "Do all the required changes please",
    "go ahead",
  ])
    assert.equal(approvesWork(reply), true, reply);
  for (const reply of [
    "OK",
    "thanks",
    "continue",
    "OK what else?",
    "Is that the most optimal remedy?",
    "yes but don't make the changes yet",
    "make the report shorter",
    "do this without editing anything",
    "do a review of the auth module",
    "fix the empty message parser",
    "add a section on latency to the write-up",
  ])
    assert.equal(approvesWork(reply), false, reply);
});

test("relayed PR news selects the PR playbook without a judgment", async () => {
  for (const news of [
    "There are review comments",
    "There’s a review comment",
    "There are some review comments",
    "There is a review comment",
    "review comments to address",
    "review comments are there",
    "CI failed",
    "CI has completed",
  ])
    assert.equal(localTaskType(news), "babysit", news);
  for (const other of [
    "There are review comments and I want the layout changed too",
    "the CI failed message is wrong in the footer",
    "merged",
  ])
    assert.equal(localTaskType(other), undefined, other);
  for (const ask of ["Create the PR please", "Open the PR", "Yeah create the PR please"])
    assert.equal(localTaskType(ask), "pr", ask);
  const h = harness({ fail: true });
  h.setBranch([user("Create the PR please"), assistant("Opened #42")]);
  const section = await h.start("CI failed");
  assert.match(section, /fix locally, then ask before pushing/);
  assert.equal(h.asks.length, 0);
});

test("none, an unsure answer, or a dead judge inject nothing", async () => {
  for (const h of [
    harness({ answers: () => ({ task_type: choice("none", 0.9) }) }),
    harness({ answers: () => ({ task_type: choice("feature", 0.2) }) }),
    harness({ fail: true }),
  ]) {
    assert.equal(await h.start("what time is it in tokyo"), undefined);
  }
});

test("a continuation keeps the playbook without judging again", async () => {
  const h = harness({ answers: () => ({ task_type: choice("refactor", 0.9) }) });
  const first = "refactor the session parser so the three readers share one tokenizer";
  await h.start(first);
  h.setBranch([user(first), assistant("done the first pass")]);
  const again = await h.start("also the tokenizer tests");
  assert.equal(h.asks.length, 1);
  assert.match(again, /## Playbook: refactor/);
});

test("a new task is judged again and can drop the playbook", async () => {
  let type = "investigation";
  const h = harness({ answers: () => ({ task_type: choice(type, 0.9) }) });
  await h.start("how does the compaction judge decide what to keep");
  h.setBranch([user("how does the compaction judge decide what to keep"), assistant("it ranks")]);
  type = "none";
  const next = await h.start("completely different: which weekday was 1 march 2020 in london");
  assert.equal(h.asks.length, 2);
  assert.equal(next, undefined);
});

test("a run started by a custom message is not judged", async () => {
  const h = harness({ answers: () => ({ task_type: choice("bug", 0.9) }) });
  assert.equal(await h.start("", "custom"), undefined);
  assert.equal(h.asks.length, 0);
});

test("subagent children and PI_ROUTER_PLAYBOOKS=off never judge", async () => {
  process.env.PI_SUBAGENT_CHILD = "1";
  const child = harness({ answers: () => ({ task_type: choice("bug", 0.9) }) });
  assert.equal(await child.start("fix the failing test"), undefined);
  delete process.env.PI_SUBAGENT_CHILD;
  process.env.PI_ROUTER_PLAYBOOKS = "off";
  const off = harness({ answers: () => ({ task_type: choice("bug", 0.9) }) });
  assert.equal(await off.start("fix the failing test"), undefined);
  assert.equal(child.asks.length + off.asks.length, 0);
});

test("router off prevents playbook judgments even with a physical model", async () => {
  process.env.PI_ROUTER = "off";
  const h = harness({ selected: LUNA, answers: () => ({ task_type: choice("bug") }) });
  assert.equal(await h.start("fix the parser"), undefined);
  assert.equal(h.asks.length, 0);
  await h.command("on");
  assert.match(await h.start("fix the parser"), /Playbook/);
  await h.command("off");
  assert.equal(await h.start("fix the parser"), undefined);
  assert.equal(h.asks.length, 1);
});

test("off cancels a pending playbook judgment and off/on cannot revive its result", async () => {
  let resolve;
  const h = harness({
    answers: () =>
      new Promise((done) => {
        resolve = done;
      }),
  });
  const pending = h.start("fix the empty message parser");
  assert.equal(h.asks.length, 1);
  await h.command("off");
  assert.equal(h.asks[0].signal.aborted, true);
  await h.command("on");
  resolve({ task_type: choice("bug", 0.9) });
  assert.equal(await pending, undefined);
  assert.equal(h.entries.length, 0);
});

test("off/on during candidate discovery cannot start an old request's judgment", async () => {
  const h = harness({
    selected: { provider: "router", id: "auto" },
    answers: () => ({ difficulty: { type: "score", score: 2.6 } }),
  });
  const prompt = "audit the parser state transitions";
  const pending = h.route(prompt, [user(prompt)]);
  await h.command("off");
  await h.command("on");
  await pending;
  assert.equal(h.asks.length, 0);
});

test("prompt-only sharing omits previous conversation", async () => {
  process.env.PI_ROUTER_SHARE = "prompt";
  const h = harness({ answers: () => ({ task_type: choice("bug") }) });
  h.setBranch([user("PRIVATE CONTEXT"), assistant("PRIVATE RESPONSE")]);
  await h.start("fix the empty message parser");
  assert.equal(h.asks.length, 1);
  assert.deepEqual(h.asks[0].state.conversation, []);
});

test("with router/auto selected, one call rates both and route() reuses it", async () => {
  const h = harness({
    selected: { provider: "router", id: "auto" },
    answers: () => ({
      task_type: choice("feature", 0.9),
      difficulty: { type: "score", score: 0.4 },
    }),
  });
  const prompt = "add a --json flag to the status command";
  await h.start(prompt);
  assert.ok("difficulty" in h.asks[0].questions);
  await h.route(prompt, [user(prompt)]);
  assert.equal(h.asks.length, 1);
});

test("a pinned playbook wins over the judgment and skips the call", async () => {
  const h = harness({ answers: () => ({ task_type: choice("bug", 0.9) }) });
  await h.playbook("perf");
  assert.deepEqual(h.statuses.at(-1), { id: "playbook", text: "playbook: perf" });
  const section = await h.start("the export command throws on empty input, fix it");
  assert.match(section, /^## Playbook: performance/);
  assert.equal(h.asks.length, 0);
  assert.deepEqual(h.entries.at(-1).customType, "router-playbook");
  assert.equal(h.entries.at(-1).data.type, "perf");
  assert.equal(h.entries.at(-1).data.pinned, true);
});

test("a pin survives a task boundary; auto judges again and records no pin", async () => {
  const h = harness({ answers: () => ({ task_type: choice("bug", 0.9) }) });
  await h.playbook("pickup");
  await h.start("read the handoff and carry on");
  h.setBranch([user("read the handoff and carry on"), assistant("done")]);
  const next = await h.start("completely different: which weekday was 1 march 2020 in london");
  assert.match(next, /^## Playbook: session pickup/);
  assert.equal(h.asks.length, 0);
  await h.playbook("auto");
  const judged = await h.start("the export command throws on empty input, fix it");
  assert.match(judged, /^## Playbook: bug fix/);
  assert.equal(h.asks.length, 1);
  assert.equal(h.entries.at(-1).data.pinned, undefined);
});

test("/playbook off injects nothing and skips the judgment", async () => {
  const h = harness({ answers: () => ({ task_type: choice("bug", 0.9) }) });
  await h.playbook("off");
  assert.equal(await h.start("the export command throws on empty input, fix it"), undefined);
  assert.equal(h.asks.length, 0);
  assert.deepEqual(h.entries.at(-1).data.type, NO_PLAYBOOK);
  assert.equal(h.entries.at(-1).data.pinned, true);
});

test("a pin works with /route off, with no key and with PI_ROUTER_PLAYBOOKS=off", async () => {
  const off = harness({ answers: () => ({ task_type: choice("bug", 0.9) }) });
  await off.command("off");
  await off.playbook("refactor");
  assert.match(await off.start("tidy the parser"), /^## Playbook: refactor/);
  const keyless = harness({ fail: true });
  await keyless.playbook("design");
  assert.match(await keyless.start("work out the cache design"), /^## Playbook: figure it out/);
  process.env.PI_ROUTER_PLAYBOOKS = "off";
  const unjudged = harness({ answers: () => ({ task_type: choice("bug", 0.9) }) });
  await unjudged.playbook("pause");
  assert.match(await unjudged.start("stop here for today"), /^## Playbook: pause safely/);
  assert.equal(off.asks.length + keyless.asks.length + unjudged.asks.length, 0);
});

test("a pin never reaches a subagent child", async () => {
  process.env.PI_SUBAGENT_CHILD = "1";
  const child = harness({ answers: () => ({ task_type: choice("bug", 0.9) }) });
  await child.playbook("bug");
  assert.equal(await child.start("fix the failing test"), undefined);
  assert.equal(child.asks.length, 0);
});

test("/playbook status says how the playbook was chosen, and session start unpins", async () => {
  const h = harness({ answers: () => ({ task_type: choice("investigation", 0.9) }) });
  await h.start("how does the compaction judge decide what to keep");
  await h.playbook("");
  assert.match(h.notes.at(-1).text, /^playbook: investigation \(judged\)/);
  await h.playbook("eval");
  await h.playbook("status");
  assert.match(h.notes.at(-1).text, /^playbook: eval \(pinned\)/);
  await h.playbook("ship-it");
  assert.equal(h.notes.at(-1).level, "warning");
  h.sessionStart();
  await h.playbook("");
  assert.match(h.notes.at(-1).text, /^playbook: not judged yet \(auto\)/);
});

test("presentation is batched on a new task and judged afresh on a continuation", async () => {
  const first = "produce five distinct interactive website prototypes so I can pick one";
  const h = harness({
    mode: "tui",
    tools: ["present_response"],
    answers: ({ state }) => ({
      task_type: choice("feature", 0.9),
      presentation: { type: "noul", noul: state.prompt === first ? 0.96 : 0.04 },
    }),
  });
  await h.start(first);
  assert.deepEqual(Object.keys(h.asks[0].questions), ["task_type", "presentation"]);
  assert.match(h.presentation(), /use present_response/);
  h.setBranch([user(first), assistant("Choose a prototype")]);
  await h.start("also write its tests");
  assert.deepEqual(Object.keys(h.asks[1].questions), ["presentation"]);
  assert.match(h.presentation(), /reply in the conversation/);
  assert.equal(h.asks.length, 2);
});

test("plain continuations and explicit formats don't need a presentation judgment", async () => {
  const h = harness({ mode: "tui", tools: ["present_response"], fail: true });
  await h.start("Explain the cache in plain text.");
  assert.deepEqual(Object.keys(h.asks[0].questions), ["task_type"]);
  assert.match(h.presentation(), /reply in the conversation/);
  h.setBranch([user("Explain the cache in plain text."), assistant()]);
  for (const prompt of ["OK!", "thanks", "go ahead", "continue", "keep going", "plain text only"]) {
    await h.start(prompt);
    assert.match(h.presentation(), /reply in the conversation/, prompt);
  }
  await h.start("Show me a preview.");
  assert.match(h.presentation(), /use present_response/);
  assert.equal(h.asks.length, 1);
  for (const prompt of [
    "compare these",
    "fix preview",
    "plain text or a preview?",
    "don't show it in a pane",
  ]) {
    await h.start(prompt);
    assert.ok(h.asks.at(-1).questions.presentation, prompt);
    assert.equal(h.presentation(), undefined);
  }
  assert.equal(h.asks.length, 5);
});

test("explicit preview keeps task and difficulty routing and respects presentation opt-out", async () => {
  const prompt = "Show me an interactive preview of the new homepage";
  const options = {
    selected: { provider: "router", id: "auto" },
    mode: "tui",
    tools: ["present_response"],
    answers: () => ({ task_type: choice("feature"), difficulty: { type: "score", score: 1 } }),
  };
  const h = harness(options);
  assert.match(await h.start(prompt), /Playbook: feature/);
  assert.deepEqual(Object.keys(h.asks[0].questions), ["task_type", "difficulty"]);
  assert.match(h.presentation(), /use present_response/);
  await h.route(prompt, [user(prompt)]);
  assert.equal(h.asks.length, 1);
  process.env.PI_ROUTER_PRESENTATION = "off";
  const off = harness(options);
  await off.start(prompt);
  assert.equal(off.presentation(), undefined);
});

test("an uncertain presentation judgment injects no instruction", async () => {
  const h = harness({
    mode: "tui",
    tools: ["present_response"],
    answers: () => ({ presentation: { type: "noul", noul: 0.55 } }),
  });
  await h.start("compare these");
  assert.equal(h.presentation(), undefined);
});
