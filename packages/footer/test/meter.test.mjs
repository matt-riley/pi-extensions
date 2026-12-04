import assert from "node:assert/strict";
import test from "node:test";
import { installMeter } from "../meter.mjs";

const MINUTE = 60_000;
const START = Date.parse("2026-12-04T20:00:00.000Z");

const assistant = (usage) => ({
  type: "message",
  timestamp: "2026-12-04T20:01:00.000Z",
  message: { role: "assistant", provider: "fixture", model: "base", usage },
});

function harness({ env = {}, branch = [], contextUsage, header, api = "anthropic-messages" } = {}) {
  const handlers = {};
  installMeter(
    { on: (event, fn) => (handlers[event] = fn) },
    { env, now: () => START + 3.25 * MINUTE },
  );
  const ctx = {
    model: { api },
    getContextUsage: () => contextUsage,
    sessionManager: {
      getBranch: () => branch,
      getHeader: () => header,
    },
  };
  return {
    run: (payload) =>
      handlers.before_provider_request({ type: "before_provider_request", payload }, ctx),
  };
}

const meterLines = (payload) => JSON.stringify(payload).match(/\[meter\]/g)?.length ?? 0;

const anthropicPayload = () => ({
  model: "claude",
  system: [{ type: "text", text: "prompt", cache_control: { type: "ephemeral" } }],
  messages: [
    { role: "user", content: "fix the bug" },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "c1",
          content: "ok",
          cache_control: { type: "ephemeral" },
        },
      ],
    },
  ],
});

test("the model meter is off by default and adds nothing to the request", () => {
  const { run } = harness();
  const payload = anthropicPayload();
  assert.equal(run(payload), undefined);
  assert.equal(meterLines(payload), 0);
});

test("PI_FOOTER_METER=1 puts exactly one meter line after the cache marker in the last user turn", () => {
  const { run } = harness({
    env: { PI_FOOTER_METER: "1" },
    contextUsage: { tokens: 12_345, contextWindow: 200_000, percent: 6.17 },
    header: { type: "session", timestamp: "2026-12-04T20:00:00.000Z" },
    branch: [
      assistant({
        input: 10_000,
        output: 2_100,
        cacheRead: 30_000,
        cacheWrite: 5_000,
        cost: { total: 0.042 },
      }),
    ],
  });
  const payload = anthropicPayload();
  const before = structuredClone(payload);
  const sent = run(payload);
  assert.deepEqual(payload, before, "the event's own payload is not mutated");
  assert.equal(sent.messages.length, 3);
  assert.deepEqual(sent.messages.slice(0, 2), before.messages.slice(0, 2));
  assert.equal(meterLines(sent), 1);
  assert.deepEqual(sent.messages[2].content, [
    { type: "tool_result", tool_use_id: "c1", content: "ok", cache_control: { type: "ephemeral" } },
    {
      type: "text",
      text: "[meter] context 12.3k / 200.0k tokens (6%) | total in 45.0k (cached 30.0k) out 2.1k | $0.042 | 3.3 min elapsed",
    },
  ]);
});

test("a meter line already at the end is replaced, never stacked", () => {
  const { run } = harness({ env: { PI_FOOTER_METER: "1" } });
  const payload = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "hello", cache_control: { type: "ephemeral" } },
          { type: "text", text: "[meter] stale" },
        ],
      },
    ],
  };
  const sent = run(payload);
  assert.equal(meterLines(sent), 1);
  assert.doesNotMatch(JSON.stringify(sent), /stale/);
  assert.equal(sent.messages.length, 1);
});

test("missing usage data gives unknown readings instead of crashing", () => {
  const handlers = {};
  installMeter({ on: (event, fn) => (handlers[event] = fn) }, { env: { PI_FOOTER_METER: "on" } });
  const sent = handlers.before_provider_request(
    { type: "before_provider_request", payload: { messages: [{ role: "user", content: "hi" }] } },
    { model: { api: "anthropic-messages" } },
  );
  assert.equal(
    sent.messages[0].content,
    "hi\n[meter] context unknown | total in 0 (cached 0) out 0 | $0.000 | unknown elapsed",
  );
});

test("a host that throws while reading usage still gets a request without an error", () => {
  const handlers = {};
  installMeter({ on: (event, fn) => (handlers[event] = fn) }, { env: { PI_FOOTER_METER: "yes" } });
  const boom = () => {
    throw new Error("no session");
  };
  const ctx = {
    model: { api: "anthropic-messages" },
    getContextUsage: boom,
    sessionManager: { getBranch: boom, getHeader: boom },
  };
  const sent = handlers.before_provider_request(
    { type: "before_provider_request", payload: anthropicPayload() },
    ctx,
  );
  assert.equal(sent, undefined);
});

test("an unknown provider API or a payload without a conversation is left alone", () => {
  const { run } = harness({ env: { PI_FOOTER_METER: "1" }, api: "some-future-api" });
  assert.equal(run(anthropicPayload()), undefined);
  const known = harness({ env: { PI_FOOTER_METER: "1" } });
  assert.equal(known.run({ model: "x" }), undefined);
});

test("only an explicit yes turns the meter on", () => {
  for (const [value, on] of [
    [undefined, false],
    ["", false],
    ["0", false],
    ["off", false],
    ["1", true],
    ["TRUE", true],
    [" on ", true],
  ]) {
    const { run } = harness({ env: value === undefined ? {} : { PI_FOOTER_METER: value } });
    assert.equal(
      run(anthropicPayload()) !== undefined,
      on,
      `PI_FOOTER_METER=${JSON.stringify(value)}`,
    );
  }
});

test("a meter line already appended to a string body is replaced, never stacked", () => {
  const { run } = harness({ env: { PI_FOOTER_METER: "1" }, api: "mistral-conversations" });
  const once = run({ messages: [{ role: "user", content: "hi" }] });
  const twice = run(once);
  assert.equal(meterLines(twice), 1);
  assert.equal(twice.messages[0].content, once.messages[0].content);
});
