// Model-visible cost/context meter for pi-footer. Off unless PI_FOOTER_METER=1.
//
// The line is added on `context_with_system`, which runs on a per-request copy of
// the full transcript just before each model call and is never saved to the
// session. So only the latest line is ever present, and it sits after every
// stored message.

import { summarizeUsage } from "./usage.mjs";
import { fmtCost, fmtTokens } from "./workspace.mjs";

const ON = new Set(["1", "true", "on", "yes"]);
const METER_PREFIX = "[meter] ";

/** Off by default: only an explicit yes turns the model-visible meter on. */
function meterEnabled(env = process.env) {
  return ON.has(
    String(env?.PI_FOOTER_METER ?? "")
      .trim()
      .toLowerCase(),
  );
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

function isMeterMessage(message) {
  if (message?.role !== "user" || !Array.isArray(message.content) || message.content.length !== 1)
    return false;
  const [block] = message.content;
  return (
    block?.type === "text" && typeof block.text === "string" && block.text.startsWith(METER_PREFIX)
  );
}

/** Drop a meter message some earlier handler left at the end, so lines never stack. */
function withoutTrailingMeter(messages) {
  let end = messages.length;
  while (end > 0 && isMeterMessage(messages[end - 1])) end--;
  return messages.slice(0, end);
}

export function installMeter(pi, { env = process.env, now = Date.now } = {}) {
  pi.on("context_with_system", (event, ctx) => {
    if (!meterEnabled(env)) return undefined;
    if (!Array.isArray(event?.messages)) return undefined;
    try {
      const messages = event.messages;
      const manager = ctx?.sessionManager;
      const at = now();
      const line = meterLine({
        contextUsage: ctx?.getContextUsage?.(),
        entries: manager?.getBranch?.() ?? [],
        header: manager?.getHeader?.(),
        now: at,
      });
      const meter = { role: "user", content: [{ type: "text", text: line }], timestamp: at };
      return { messages: [...withoutTrailingMeter(messages), meter] };
    } catch {
      // A meter is informational: never fail a model request over it.
      return undefined;
    }
  });
}
