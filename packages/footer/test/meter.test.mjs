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

function harness({ env = {}, branch = [], contextUsage, header } = {}) {
  const handlers = {};
  const pi = {
    on: (event, fn) => {
      handlers[event] = fn;
    },
  };
  installMeter(pi, { env, now: () => START + 3.25 * MINUTE });
  const ctx = {
    getContextUsage: () => contextUsage,
    sessionManager: {
      getBranch: () => branch,
      getHeader: () => header,
    },
  };
  return { handlers, ctx };
}

const meterLines = (messages) => JSON.stringify(messages).match(/\[meter\]/g)?.length ?? 0;

test("the model meter is off by default and adds nothing to the request", async () => {
  const { handlers, ctx } = harness();
  const messages = [{ role: "user", content: "hello" }];
  const result = await handlers.context_with_system({ type: "context_with_system", messages }, ctx);
  assert.equal(result, undefined);
  assert.equal(meterLines(messages), 0);
});

test("PI_FOOTER_METER=1 adds exactly one meter line at the very end of the request", async () => {
  const { handlers, ctx } = harness({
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
  const system = { role: "system", content: "prompt" };
  const user = { role: "user", content: "fix the bug" };
  const reply = {
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: "bash" }],
  };
  const toolResult = {
    role: "toolResult",
    toolCallId: "c1",
    content: [{ type: "text", text: "ok" }],
  };
  const messages = [system, user, reply, toolResult];
  const result = await handlers.context_with_system({ type: "context_with_system", messages }, ctx);
  const sent = result.messages;
  assert.equal(sent.length, messages.length + 1);
  assert.deepEqual(sent.slice(0, 4), messages);
  assert.equal(sent[0], system);
  assert.equal(meterLines(sent), 1);
  assert.deepEqual(sent[4], {
    role: "user",
    content: [
      {
        type: "text",
        text: "[meter] context 12.3k / 200.0k tokens (6%) | total in 45.0k (cached 30.0k) out 2.1k | $0.042 | 3.3 min elapsed",
      },
    ],
    timestamp: START + 3.25 * MINUTE,
  });
});

test("a meter line already at the end is replaced, never stacked", async () => {
  const { handlers, ctx } = harness({
    env: { PI_FOOTER_METER: "1" },
    contextUsage: { tokens: 1000, contextWindow: 100_000, percent: 1 },
    header: { type: "session", timestamp: "2026-12-04T20:00:00.000Z" },
  });
  const stale = {
    role: "user",
    content: [{ type: "text", text: "[meter] context 1 / 2 tokens (50%) | stale" }],
  };
  const messages = [{ role: "user", content: "hello" }, stale];
  const result = await handlers.context_with_system({ type: "context_with_system", messages }, ctx);
  assert.equal(meterLines(result.messages), 1);
  assert.equal(result.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(result.messages), /stale/);
  assert.equal(messages[1], stale, "the event's own list is not mutated");
});

test("missing usage data gives unknown readings instead of crashing", async () => {
  const handlers = {};
  installMeter({ on: (event, fn) => (handlers[event] = fn) }, { env: { PI_FOOTER_METER: "on" } });
  const result = await handlers.context_with_system(
    { type: "context_with_system", messages: [{ role: "user", content: "hi" }] },
    {},
  );
  const text = result.messages.at(-1).content[0].text;
  assert.equal(
    text,
    "[meter] context unknown | total in 0 (cached 0) out 0 | $0.000 | unknown elapsed",
  );
});

test("a host that throws while reading usage still gets a request without an error", async () => {
  const handlers = {};
  installMeter({ on: (event, fn) => (handlers[event] = fn) }, { env: { PI_FOOTER_METER: "yes" } });
  const boom = () => {
    throw new Error("no session");
  };
  const ctx = { getContextUsage: boom, sessionManager: { getBranch: boom, getHeader: boom } };
  const messages = [{ role: "user", content: "hi" }];
  const result = await handlers.context_with_system({ type: "context_with_system", messages }, ctx);
  assert.equal(result, undefined);
});

test("an event without a message list is left alone", async () => {
  const handlers = {};
  installMeter({ on: (event, fn) => (handlers[event] = fn) }, { env: { PI_FOOTER_METER: "1" } });
  assert.equal(await handlers.context_with_system({ type: "context_with_system" }, {}), undefined);
});

test("only an explicit yes turns the meter on", async () => {
  for (const [value, on] of [
    [undefined, false],
    ["", false],
    ["0", false],
    ["off", false],
    ["1", true],
    ["TRUE", true],
    [" on ", true],
  ]) {
    const handlers = {};
    installMeter(
      { on: (event, fn) => (handlers[event] = fn) },
      { env: value === undefined ? {} : { PI_FOOTER_METER: value } },
    );
    const result = await handlers.context_with_system(
      { type: "context_with_system", messages: [{ role: "user", content: "hi" }] },
      {},
    );
    assert.equal(result !== undefined, on, `PI_FOOTER_METER=${JSON.stringify(value)}`);
  }
});
