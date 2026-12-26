import { test } from "node:test";
import assert from "node:assert/strict";

import { validateRequest } from "../../../shared/systemone-request.mjs";
import {
  LEAK_WARNING,
  MAX_TRIAGE_PER_SESSION,
  buildFailureQuestions,
  isTriageEcho,
  judgeFailure,
  memoKeyFor,
  readTriage,
  rememberTriage,
  shouldTriage,
  timeoutAdvice,
  triageText,
} from "../triage.mjs";

const noul = (value) => ({ type: "noul", noul: value });
const choiceAnswer = (choice, confidence = 0.9) => ({
  type: "choice",
  choice,
  confidence,
  probabilities: { [choice]: confidence },
});

test("the question set names the state it is asked about", () => {
  const questions = buildFailureQuestions();
  assert.deepEqual(Object.keys(questions).sort(), ["failure_class", "leaks_secret"]);
  assert.equal(questions.failure_class.type, "choice");
  assert.equal(questions.leaks_secret.type, "noul");
  // Six labels, all with a meaning: a choice with thin criteria is a guess.
  assert.deepEqual(Object.keys(questions.failure_class.criteria).sort(), [
    "code_bug",
    "environment",
    "no_failure",
    "permission",
    "transient",
    "user_error",
  ]);
  for (const [label, meaning] of Object.entries(questions.failure_class.criteria)) {
    assert.ok(meaning && meaning.length > 10, `${label} carries its own meaning`);
  }
  assert.match(questions.failure_class.instructions, /`output`/);
  assert.match(questions.failure_class.instructions, /`action`/);
  assert.match(questions.leaks_secret.instructions, /`output`/);
});

test("readTriage keeps a usable class and ignores an invented one", () => {
  assert.deepEqual(
    readTriage({ failure_class: choiceAnswer("transient"), leaks_secret: noul(0.1) }),
    {
      failureClass: "transient",
      confidence: 0.9,
      leaksSecret: 0.1,
    },
  );
  // A label outside the criteria is not a class: it must not pick advice.
  const invented = readTriage({ failure_class: choiceAnswer("flaky_infrastructure") });
  assert.equal(invented.failureClass, null);
  assert.equal(invented.confidence, null);
  assert.equal(readTriage({}).failureClass, null);
  assert.equal(readTriage().leaksSecret, null);
  // A choice answer with no confidence falls back to its own probability.
  assert.equal(readTriage({ failure_class: choiceAnswer("code_bug", 0.8) }).confidence, 0.8);
});

test("triageText advises per class and stays quiet when it should", () => {
  assert.match(triageText({ failureClass: "code_bug", confidence: 0.9 }), /fix the code/);
  assert.match(
    triageText({ failureClass: "transient", confidence: 0.7 }),
    /retry the same command once/,
  );
  assert.match(triageText({ failureClass: "permission", confidence: 0.7 }), /ask the user/);
  assert.match(triageText({ failureClass: "environment", confidence: 0.7 }), /fix the machine/);
  assert.match(
    triageText({ failureClass: "user_error", confidence: 0.7 }),
    /arguments or the directory/,
  );

  // Below the floor, in the moment, the wrong advice is worse than none.
  assert.equal(triageText({ failureClass: "code_bug", confidence: 0.5 }), null);
  assert.equal(triageText({ failureClass: "no_failure", confidence: 1 }), null);
  assert.equal(triageText({}), null);
  assert.equal(triageText(null), null);
  // Every class the classifier can answer with has advice, except a non-failure.
  for (const failureClass of Object.keys(buildFailureQuestions().failure_class.criteria))
    assert.equal(
      triageText({ failureClass, confidence: 0.9 }) === null,
      failureClass === "no_failure",
      `${failureClass} advice`,
    );
});

test("a leaked secret is warned about first, whatever the class", () => {
  const text = triageText({ failureClass: "code_bug", confidence: 0.9, leaksSecret: 0.97 });
  assert.ok(text.startsWith(LEAK_WARNING), "the leak comes first");
  assert.match(text, /fix the code/);
  assert.match(triageText({ leaksSecret: 0.95 }), /do not repeat the value/);
  assert.equal(triageText({ leaksSecret: 0.4, failureClass: "no_failure" }), null);
  assert.equal(triageText({ leaksSecret: null }), null);
});

test("judgeFailure clips the state, validates it, and fails open", async () => {
  const calls = [];
  const problems = [];
  const ask = async (request) => {
    calls.push(request);
    try {
      validateRequest(request);
    } catch (error) {
      problems.push(error.message);
    }
    return {
      model: "test",
      usage: null,
      answers: { failure_class: choiceAnswer("transient"), leaks_secret: noul(0.02) },
    };
  };

  const judged = await judgeFailure({
    toolName: "bash",
    action: "pnpm test",
    cwd: "/repo",
    output: "x".repeat(5000),
    ask,
  });
  assert.deepEqual(problems, [], "the request passes the production validator");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].state.tool, "bash");
  assert.equal(calls[0].state.action, "pnpm test");
  assert.equal(calls[0].state.cwd, "/repo");
  assert.ok(calls[0].state.output.length < 5000, "the output is clipped before it is sent");
  assert.equal(judged.failureClass, "transient");
  assert.equal(judged.unavailable, false);
  assert.match(triageText(judged), /retry the same command once/);

  // A provider that throws is a missing classification, never a lost tool result.
  const broken = await judgeFailure({
    toolName: "bash",
    output: "boom",
    ask: async () => {
      throw new Error("network");
    },
  });
  assert.equal(broken.unavailable, true);
  assert.equal(broken.failureClass, null);
  assert.equal(triageText(broken), null);
  assert.match(broken.reason, /network/);

  // And so is a provider that answers with nothing usable.
  const empty = await judgeFailure({
    toolName: "bash",
    output: "boom",
    ask: async () => ({ answers: {} }),
  });
  assert.equal(empty.unavailable, false);
  assert.equal(triageText(empty), null);
});

test("only the exact first nested error from this call is an echo", () => {
  const state = { seen: new Set() };
  const nested = { toolName: "bash", toolCallId: "run/1" };
  const content = [
    { type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\n" },
    {
      type: "text",
      text: "Script error:\nError: failed\n\nTool calls made before the failure (they are not undone): bash (error)",
    },
  ];
  const outer = { toolName: "codemode", toolCallId: "run", content };
  rememberTriage(state, { ...nested, toolCallId: "run/2" }, "failed", "raw");
  assert.equal(isTriageEcho(state, outer), false);
  rememberTriage(state, nested, "failed", "raw");
  assert.equal(isTriageEcho(state, outer), true);
  assert.equal(isTriageEcho(state, { ...outer, toolCallId: "other" }), false);
  assert.equal(isTriageEcho(state, { ...outer, content: [...content, content[0]] }), false);
  const retry = { ...nested, toolCallId: "other/1" };
  rememberTriage(state, retry, "failed");
  assert.equal(isTriageEcho(state, { ...outer, toolCallId: "other" }), false);
  rememberTriage(state, retry, "raw");
  const body = { ...content[1], text: content[1].text.replace("failed", "raw") };
  const header = { ...content[0], text: content[0].text.replace("0.1", "2.3") };
  assert.equal(
    isTriageEcho(state, { ...outer, toolCallId: "other", content: [header, body] }),
    true,
  );
});

test("incomplete triage events never suppress a judgment or throw", () => {
  const state = { seen: new Set() };
  for (const event of [undefined, {}, { toolCallId: 1 }]) {
    rememberTriage(state, event, "failed");
    assert.equal(isTriageEcho(state, event), false);
  }
  rememberTriage(null, { toolCallId: "run/1" }, "failed");
  assert.equal(state.seen.size, 0);
});

test("a repeated failure is judged once, up to a cap", () => {
  const state = { seen: new Set(), judged: 0 };
  const key = memoKeyFor({ toolName: "bash", output: "same failure" });
  assert.equal(shouldTriage(state, key), true, "first sighting is judged");
  assert.equal(shouldTriage(state, key), false, "the same failure is not judged twice");
  assert.equal(state.judged, 1);
  assert.equal(
    shouldTriage(state, memoKeyFor({ toolName: "bash", output: "other failure" })),
    true,
  );

  const capped = { seen: new Set(), judged: MAX_TRIAGE_PER_SESSION };
  assert.equal(shouldTriage(capped, "fresh"), false);
  assert.equal(capped.judged, MAX_TRIAGE_PER_SESSION, "a refusal does not spend the cap");
});

test("a redaction is a leak signal, not a question for the model", async () => {
  // The redactor replaced something before the request left, so the model
  // answering "does the output contain a secret?" cannot see what it was. The
  // count it reports is evidence; the model's 0.1 here is not a contradiction.
  const judged = await judgeFailure({
    toolName: "bash",
    action: "env | grep -i token",
    output: "GITHUB_TOKEN=<REDACTED:github>",
    ask: async () => ({
      redactions: 1,
      answers: {
        failure_class: { type: "choice", choice: "no_failure", confidence: 1 },
        leaks_secret: noul(0.1),
      },
    }),
  });
  assert.equal(judged.redacted, 1);
  assert.equal(judged.leaksSecret, 1, "a redaction is certain, not inferred");
  assert.match(triageText(judged), /do not repeat the value/);
  // A clean run trusts the model's own reading, at the published threshold.
  const unclear = await judgeFailure({
    toolName: "bash",
    output: "ok",
    ask: async () => ({ redactions: 0, answers: { leaks_secret: noul(0.77) } }),
  });
  assert.equal(unclear.leaksSecret, 0.77);
  assert.equal(triageText(unclear), null, "0.77 is not the leak line");
});

test("noisy checks retain the exact diagnostic and distinguish equal-length failures", async () => {
  const noise = "build step ok\n".repeat(220);
  for (const [before, after] of [
    ["", noise],
    [noise, noise],
    [noise, ""],
  ]) {
    const output = before + "error: ENOENT\n" + after;
    let excerpt;
    await judgeFailure({
      output,
      ask: async ({ state }) => {
        excerpt = state.output;
        return { answers: {} };
      },
    });
    assert.ok(excerpt.length <= 2000);
    assert.ok(excerpt.includes("error: ENOENT"));
    assert.notEqual(
      memoKeyFor({ output }),
      memoKeyFor({ output: output.replace("ENOENT", "EACCES") }),
    );
  }
});

test("memoKeyFor keys on what the question actually sees", () => {
  const long = "y".repeat(4000);
  assert.equal(
    memoKeyFor({ toolName: "bash", output: long }),
    memoKeyFor({ toolName: "bash", output: long }),
  );
  assert.notEqual(
    memoKeyFor({ toolName: "bash", output: long }),
    memoKeyFor({ toolName: "edit", output: long }),
  );
  assert.notEqual(
    memoKeyFor({ toolName: "bash", output: "a" }),
    memoKeyFor({ toolName: "bash", output: "b" }),
  );
});

test("a call stopped at its time limit is not to be rerun unchanged", () => {
  for (const [output, seconds] of [
    ["Script timed out: Execution timed out after 240000 ms\nTool calls made before", 240],
    ["partial output\n\nCommand timed out after 120 seconds", 120],
    ["Error: Command timed out after 90 seconds", 90],
  ]) {
    const advice = timeoutAdvice(output);
    assert.match(advice, new RegExp(`stopped after ${seconds}s, so do not rerun it unchanged\\.`));
    assert.match(advice, /First check what the interrupted work already did\./);
    assert.match(advice, /background job \(`terminal_start`\), set a longer timeout/);
  }
});

test("output that only mentions a timeout is judged as before", () => {
  for (const output of [
    "TypeSafe request timed out after 5000ms",
    "  assert: 'Command timed out after 5 seconds' was expected",
    "fetch failed: ETIMEDOUT",
    "",
    undefined,
  ])
    assert.equal(timeoutAdvice(output), null, String(output));
});

test("the extension gives the timeout advice without a TypeSafe key", async (t) => {
  const key = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  t.after(() => {
    if (key !== undefined) process.env.TYPESAFE_API_KEY = key;
  });
  const { default: extension } = await import("../index.ts");
  const handlers = {};
  extension({
    on: (name, fn) => (handlers[name] ??= []).push(fn),
    registerTool: () => {},
    registerCommand: () => {},
    appendEntry: () => {},
  });
  const event = {
    toolName: "codemode",
    toolCallId: "t1",
    input: {},
    isError: true,
    content: [{ type: "text", text: "Script timed out: Execution timed out after 240000 ms" }],
  };
  const results = [];
  for (const handler of handlers.tool_result)
    results.push(await handler(event, { cwd: process.cwd(), ui: {} }));
  const text = JSON.stringify(results);
  assert.match(text, /do not rerun it unchanged/);
  assert.doesNotMatch(text, /retry the same command once/);
});
