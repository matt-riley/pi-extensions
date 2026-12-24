// Model-visible cost/context meter for pi-footer. Off unless PI_FOOTER_METER=1.
//
// The line is added on `before_provider_request`, which sees the provider payload
// after pi-ai has placed its cache breakpoints (Anthropic `cache_control` on the
// last block of the last user message, Bedrock's `cachePoint` block after it).
// The line goes after that marker, inside the existing last user turn, so the
// cached prefix is unchanged and no second user turn is added. The payload is
// per request and never saved, so only the latest line is present.

import { loadPackageSettings } from "../../shared/package-settings.mjs";
import { summarizeUsage } from "./usage.mjs";
import { fmtCost, fmtTokens } from "./workspace.mjs";

const METER_PREFIX = "[meter] ";

/** Off by default: enable via footer.meter in pi-extensions.json (or deprecated PI_FOOTER_METER). */
function meterEnabled(env = process.env, ctx = undefined) {
  return loadPackageSettings("footer", { env, ctx }).meter;
}

const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

function contextPart(usage) {
  if (!usage || !finite(usage.tokens)) return "context unknown";
  const tokens = fmtTokens(usage.tokens);
  if (!finite(usage.contextWindow) || usage.contextWindow === 0) return `context ${tokens} tokens`;
  const percent = finite(usage.percent)
    ? usage.percent
    : (usage.tokens / usage.contextWindow) * 100;
  return `context ${tokens} / ${fmtTokens(usage.contextWindow)} tokens (${Math.round(percent)}%)`;
}

function totalsPart(entries) {
  const report = summarizeUsage(Array.isArray(entries) ? entries : []);
  const sum = (key) => report.models.reduce((total, row) => total + row[key], 0);
  // Pi keeps fresh input, cache reads and cache writes apart; "total in" adds them,
  // as the Freehand meter's input count includes cached tokens.
  const totalIn = sum("input") + sum("cacheRead") + sum("cacheWrite");
  const missingTokens = report.models.some((row) => row.missingTokenFields > 0);
  const tokens =
    report.requests > 0 && missingTokens && totalIn === 0 && sum("output") === 0
      ? "total in unknown out unknown"
      : `total in ${fmtTokens(totalIn)} (cached ${fmtTokens(sum("cacheRead"))}) out ${fmtTokens(sum("output"))}`;
  const costs = report.models.filter((row) => row.cost !== null);
  const missingCosts = report.models.some((row) => row.missingCosts > 0);
  let cost = "unknown";
  if (costs.length > 0) {
    cost = fmtCost(costs.reduce((total, row) => total + row.cost, 0)) + (missingCosts ? "+" : "");
  } else if (report.requests === 0) cost = fmtCost(0);
  return `${tokens} | ${cost}`;
}

function elapsedPart(header, now) {
  const started = Date.parse(header?.timestamp ?? "");
  if (!Number.isFinite(started)) return "unknown elapsed";
  const minutes = Math.max(0, now - started) / 60_000;
  return `${minutes.toFixed(1)} min elapsed`;
}

/** One plain-text line: context size, tokens so far with the cached share, cost, elapsed time. */
function meterLine({ contextUsage, entries, header, now = Date.now() } = {}) {
  return `${METER_PREFIX}${contextPart(contextUsage)} | ${totalsPart(entries)} | ${elapsedPart(header, now)}`;
}

const METER_TEXT = /^\[meter\] /;
const TRAILING_METER_LINE = /\n\[meter\] [^\n]*$/;

const isObject = (value) => value !== null && typeof value === "object";

/** A block that carries a provider cache breakpoint: Anthropic-style or Bedrock's cachePoint. */
const isCacheMarker = (block) =>
  isObject(block) && (block.cache_control !== undefined || block.cachePoint !== undefined);

const isMeterText = (text) => typeof text === "string" && METER_TEXT.test(text);

/**
 * Where each provider API keeps the conversation in its request payload, and how a
 * plain text block and a user turn look there. Checked against pi-ai 1.8.0's own
 * stream functions (see test/meter-payload.test.mjs).
 */
const SHAPES = {
  "anthropic-messages": {
    list: "messages",
    text: (t) => ({ type: "text", text: t }),
    user: "anthropic",
  },
  "bedrock-converse-stream": { list: "messages", text: (t) => ({ text: t }), user: "bedrock" },
  "openai-completions": {
    list: "messages",
    text: (t) => ({ type: "text", text: t }),
    user: "string",
  },
  "mistral-conversations": {
    list: "messages",
    text: (t) => ({ type: "text", text: t }),
    user: "string",
  },
  "openai-responses": {
    list: "input",
    text: (t) => ({ type: "input_text", text: t }),
    user: "responses",
  },
  "azure-openai-responses": {
    list: "input",
    text: (t) => ({ type: "input_text", text: t }),
    user: "responses",
  },
  "openai-codex-responses": {
    list: "input",
    text: (t) => ({ type: "input_text", text: t }),
    user: "responses",
  },
  "google-generative-ai": { list: "contents", text: (t) => ({ text: t }), user: "google" },
  "google-vertex": { list: "contents", text: (t) => ({ text: t }), user: "google" },
};

function newUserTurn(kind, line) {
  if (kind === "bedrock") return { role: "user", content: [{ text: line }] };
  if (kind === "google") return { role: "user", parts: [{ text: line }] };
  if (kind === "responses") return { role: "user", content: [{ type: "input_text", text: line }] };
  if (kind === "anthropic") return { role: "user", content: [{ type: "text", text: line }] };
  return { role: "user", content: line };
}

function blockText(block) {
  if (typeof block === "string") return block;
  if (isObject(block) && typeof block.text === "string") return block.text;
  return undefined;
}

/** Insert the line into a user turn's content, after the last cache marker in it. */
function withLineInUserTurn(message, shape, line) {
  const key = Array.isArray(message.parts) ? "parts" : "content";
  const content = message[key];
  if (typeof content === "string") {
    // A string body cannot carry a cache marker, so appending keeps the prefix.
    // Replace a meter line an earlier handler appended to the same string.
    const base = content.replace(TRAILING_METER_LINE, "");
    return { ...message, [key]: `${base}\n${line}` };
  }
  if (!Array.isArray(content)) return undefined;
  const blocks = content.filter((block) => !isMeterText(blockText(block)));
  const marker = blocks.findLastIndex(isCacheMarker);
  const at = marker === -1 ? blocks.length : marker + 1;
  return { ...message, [key]: [...blocks.slice(0, at), shape.text(line), ...blocks.slice(at)] };
}

const isMeterOnlyUserTurn = (message) => {
  if (message?.role !== "user") return false;
  const content = message.parts ?? message.content;
  if (typeof content === "string") return isMeterText(content);
  return Array.isArray(content) && content.length === 1 && isMeterText(blockText(content[0]));
};

/**
 * Put the meter at the very end of a provider payload without moving any cache
 * breakpoint. Returns a new payload, or undefined when the shape is unknown.
 */
function placeMeterInPayload(payload, api, line) {
  const shape = SHAPES[api];
  if (!shape || !isObject(payload)) return undefined;
  const list = payload[shape.list];
  if (!Array.isArray(list) || list.length === 0) return undefined;
  // Drop a meter-only user turn an earlier handler appended, so lines never stack.
  let end = list.length;
  while (end > 0 && isMeterOnlyUserTurn(list[end - 1])) end--;
  const kept = list.slice(0, end);
  const last = kept.at(-1);
  let next;
  if (last?.role === "user") {
    const folded = withLineInUserTurn(last, shape, line);
    if (!folded) return undefined;
    next = [...kept.slice(0, -1), folded];
  } else {
    // After an assistant, tool or tool-output turn a new user turn keeps roles valid.
    next = [...kept, newUserTurn(shape.user, line)];
  }
  return { ...payload, [shape.list]: next };
}

export function installMeter(pi, { env = process.env, now = Date.now } = {}) {
  pi.on("before_provider_request", (event, ctx) => {
    if (!meterEnabled(env, ctx)) return undefined;
    try {
      const manager = ctx?.sessionManager;
      const line = meterLine({
        contextUsage: ctx?.getContextUsage?.(),
        entries: manager?.getBranch?.() ?? [],
        header: manager?.getHeader?.(),
        now: now(),
      });
      return placeMeterInPayload(event?.payload, ctx?.model?.api, line);
    } catch {
      // A meter is informational: never fail a model request over it.
      return undefined;
    }
  });
}
