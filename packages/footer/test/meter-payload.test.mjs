import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { installMeter } from "../meter.mjs";
import { CONVERSATIONS, capturePayload, loadPiAiStreams, modelFor } from "./pi-ai-payloads.mjs";

const piAi = await loadPiAiStreams();
const fixtures = JSON.parse(
  readFileSync(new URL("./fixtures/pi-ai-payloads.json", import.meta.url), "utf8"),
);
const LINE = "[meter] context unknown | total in 0 (cached 0) out 0 | $0.000 | unknown elapsed";

function meterHandler(env = { PI_FOOTER_METER: "1" }) {
  const handlers = {};
  installMeter({ on: (event, fn) => (handlers[event] = fn) }, { env });
  return handlers;
}

const isMarker = (block) =>
  block && typeof block === "object" && (block.cachePoint !== undefined || block.cache_control);

/**
 * The cached prefix in wire order (tools, system, messages): everything up to and
 * including the last block that carries a cache marker. Undefined when the
 * payload has no marker at all.
 */
function cachedPrefix(payload) {
  const copy = structuredClone(payload);
  const segments = [];
  if (Array.isArray(copy.tools)) segments.push({ owner: copy, key: "tools" });
  if (Array.isArray(copy.system)) segments.push({ owner: copy, key: "system" });
  const listKey = ["messages", "input", "contents"].find((key) => Array.isArray(copy[key]));
  const list = listKey ? copy[listKey] : [];
  for (let s = 0; s < segments.length; s++) {
    const blocks = segments[s].owner[segments[s].key];
    const marker = blocks.findLastIndex(isMarker);
    if (marker !== -1) segments[s].marker = marker;
  }
  const messageMarkers = list.map((m) => {
    const blocks = m?.content ?? m?.parts;
    return Array.isArray(blocks) ? blocks.findLastIndex(isMarker) : -1;
  });
  const lastMessageWithMarker = messageMarkers.findLastIndex((i) => i !== -1);
  if (lastMessageWithMarker !== -1) {
    const m = list[lastMessageWithMarker];
    const key = Array.isArray(m.content) ? "content" : "parts";
    list[lastMessageWithMarker] = {
      ...m,
      [key]: m[key].slice(0, messageMarkers[lastMessageWithMarker] + 1),
    };
    list.length = lastMessageWithMarker + 1;
    return copy;
  }
  // No marker in the conversation: the prefix ends at the last system/tools marker.
  for (let s = segments.length - 1; s >= 0; s--) {
    if (segments[s].marker === undefined) continue;
    segments[s].owner[segments[s].key] = segments[s].owner[segments[s].key].slice(
      0,
      segments[s].marker + 1,
    );
    for (let t = s + 1; t < segments.length; t++) segments[t].owner[segments[t].key] = [];
    if (listKey) copy[listKey] = [];
    return copy;
  }
  return undefined;
}

function conversation(payload) {
  return payload.messages ?? payload.input ?? payload.contents ?? [];
}

function consecutiveUserPairs(list) {
  let pairs = 0;
  for (let i = 1; i < list.length; i++)
    if (list[i]?.role === "user" && list[i - 1]?.role === "user") pairs++;
  return pairs;
}

/** Model API for a fixture key "api | cache x | turn". */
const apiOf = (key) => key.split(" | ")[0];

const METER_TEXT = /^\[meter\] /;
const TRAILING_METER_LINE = /\n\[meter\] [^\n]*$/;

/**
 * The payload with the meter's own text removed: a meter-only trailing user turn is
 * dropped, meter text blocks are dropped from the last turn, and a meter line
 * appended to a string body is cut off. Everything else must be untouched.
 */
function withoutMeter(payload) {
  const copy = structuredClone(payload);
  const listKey = ["messages", "input", "contents"].find((key) => Array.isArray(copy[key]));
  const list = copy[listKey];
  const blocksOf = (m) => (Array.isArray(m?.content) ? m.content : m?.parts);
  const meterOnly = (m) => {
    if (m?.role !== "user") return false;
    const blocks = blocksOf(m);
    if (typeof (m.content ?? m.parts) === "string") return METER_TEXT.test(m.content ?? m.parts);
    return Array.isArray(blocks) && blocks.length === 1 && METER_TEXT.test(blocks[0]?.text);
  };
  while (list.length > 1 && meterOnly(list.at(-1))) list.pop();
  const last = list.at(-1);
  if (last?.role === "user") {
    const key = Array.isArray(last.parts) ? "parts" : "content";
    if (typeof last[key] === "string") last[key] = last[key].replace(TRAILING_METER_LINE, "");
    else if (Array.isArray(last[key]))
      last[key] = last[key].filter((block) => !METER_TEXT.test(block?.text));
  }
  return copy;
}

const wire = (value) => JSON.stringify(value);

for (const [key, off] of Object.entries(fixtures.payloads)) {
  test(`${key}: cached prefix unchanged, no new adjacent user turns, meter last`, async () => {
    const model = modelFor(apiOf(key));
    const handlers = meterHandler();
    const returned = await handlers.before_provider_request(
      { type: "before_provider_request", payload: structuredClone(off) },
      { model },
    );
    assert.notEqual(returned, undefined, "the meter was placed for this API");
    const on = returned;

    // (a) Everything except the meter's own text is byte-identical to meter-off,
    // including any cache_control or cachePoint block and all that precedes it.
    assert.equal(
      wire(withoutMeter(on)),
      wire(off),
      "(a) payload without the meter equals the meter-off payload",
    );
    const prefixOff = cachedPrefix(off);
    if (prefixOff !== undefined) {
      assert.equal(
        wire(cachedPrefix(on)),
        wire(prefixOff),
        "(a) cached prefix up to and including the last cache marker is byte-identical",
      );
    }

    assert.equal(
      consecutiveUserPairs(conversation(on)),
      consecutiveUserPairs(conversation(off)),
      "(b) no new adjacent user-role messages",
    );
    assert.equal(wire(on).match(/\[meter\]/g)?.length, 1);
    const last = conversation(on).at(-1);
    const blocks = last.content ?? last.parts;
    const lastBlock = Array.isArray(blocks) ? blocks.at(-1) : blocks;
    const lastText = typeof lastBlock === "string" ? lastBlock : lastBlock?.text;
    assert.ok(
      typeof lastText === "string" && lastText.endsWith(LINE),
      `(c) meter is the very last content, got ${wire(lastText)}`,
    );
  });
}

function liveSkipReason() {
  if (!piAi) return "pi-ai not installed (set PI_AI_MODULE_DIR)";
  if (piAi.version !== fixtures.piAiVersion) {
    return `installed pi-ai is ${piAi.version}, fixtures were recorded with ${fixtures.piAiVersion}`;
  }
  return false;
}

test(
  "recorded payloads still match what the installed pi-ai produces",
  {
    skip: liveSkipReason(),
  },
  async () => {
    for (const [key, recorded] of Object.entries(fixtures.payloads)) {
      const [api, cache, turn] = key.split(" | ");
      const live = await capturePayload(
        piAi.streams[api],
        modelFor(api),
        CONVERSATIONS[turn],
        cache.replace("cache ", ""),
      );
      // JSON round trip: fixtures cannot hold keys whose value is undefined.
      assert.equal(wire(JSON.parse(wire(live))), wire(recorded), key);
    }
  },
);
