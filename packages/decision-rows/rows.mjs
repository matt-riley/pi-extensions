// rows.mjs — one transcript row per saved decision entry.
//
// Several packages record their judgements with pi.appendEntry. Those entries
// never enter model context and, without a renderer, never show anywhere. This
// module turns the ones that carry news into a single collapsed line (expanded
// adds detail lines), and returns null for the rest so pi draws nothing.
//
// Only fields the entry already stores are read, and only the ones listed here
// are printed: prompt-coach's prompt text, probe and file names are never shown,
// and a Jev entry has no prompt or state to show. Every printed string is
// stripped of control characters, because a stored value could hold an ANSI
// escape that would repaint the terminal.

import { flagOff } from "../../shared/env-flag.mjs";
import { loadPackageSettings } from "../../shared/package-settings.mjs";
import { shortSha } from "../../shared/revision.mjs";
import { VERDICT_ENTRY } from "../../shared/verdict.mjs";

export const ROUTER_DECISION = "router-decision";
export const ROUTER_PLAYBOOK = "router-playbook";
export const JEV_DECISION = "jev-decision";
export const PROMPT_COACH_DECISION = "prompt-coach-decision";
export const RECOVER_NOTE = "recover-note";
export const ENTRY_TYPES = [
  ROUTER_DECISION,
  ROUTER_PLAYBOOK,
  JEV_DECISION,
  VERDICT_ENTRY,
  PROMPT_COACH_DECISION,
  RECOVER_NOTE,
];

/** How much to show: "off", "changes" (the default) or "all". */
export function rowMode(value) {
  if (flagOff(value)) return "off";
  return String(value ?? "")
    .trim()
    .toLowerCase() === "all"
    ? "all"
    : "changes";
}

const MAX_TEXT = 80;

/** A stored value as one short, printable line. */
function clean(value) {
  const text = String(value ?? "")
    // oxlint-disable-next-line no-control-regex -- stripping control characters is the point.
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function fixed(value, digits = 2) {
  const numeric = number(value);
  return numeric === null ? null : numeric.toFixed(digits);
}

/** The model id after its provider prefix: "anthropic/claude-x" → "claude-x". */
function shortModel(key) {
  const text = clean(key);
  return text ? text.split("/").pop() : "?";
}

function ms(value) {
  const numeric = number(value);
  return numeric === null ? null : `${Math.round(numeric)}ms`;
}

function join(parts) {
  return parts.filter(Boolean).join(" · ");
}

function detail(label, value) {
  if (value === null || value === undefined || value === "") return null;
  return `${label}: ${typeof value === "string" ? clean(value) : value}`;
}

function details(list) {
  return list.filter(Boolean);
}

// Router outcomes that change nothing: the turn stayed where it was.
const QUIET_ROUTER = new Set(["held", "no-rating", "aborted"]);

function routerDecision(data, mode) {
  const outcome = clean(data.outcome) || "unknown";
  const quiet = QUIET_ROUTER.has(outcome) || /^no-.+-model$/.test(outcome);
  if (quiet && mode !== "all") return null;
  const difficulty = fixed(data.difficulty);
  const to = data.to
    ? `${shortModel(data.to)}${data.toThinking ? `@${clean(data.toThinking)}` : ""}`
    : null;
  let head;
  if (outcome === "judge-failed") head = `judge failed, stayed on ${shortModel(data.from)}`;
  else if (to) head = `${outcome} → ${to}`;
  else head = `${outcome} on ${shortModel(data.from)}`;
  const tone = outcome === "judge-failed" || outcome === "failover" ? "warning" : "muted";
  return {
    tag: "router",
    tone,
    head: join([head, difficulty && `difficulty ${difficulty}`, data.tier && clean(data.tier)]),
    details: details([
      detail("from", data.from),
      detail("to", data.to),
      detail("threshold", fixed(data.threshold)),
      typeof data.boundary === "boolean" && detail("new task", data.boundary ? "yes" : "no"),
      number(data.contextTokens) !== null &&
        detail("context", `${Math.round(data.contextTokens / 1000)}k tokens`),
      detail("judged in", ms(data.latencyMs)),
      detail("error", data.error),
    ]),
  };
}

function routerPlaybook(data, mode) {
  const type = clean(data.type);
  const loaded = type && type !== "none";
  if (!loaded && !data.pinned && mode !== "all") return null;
  return {
    tag: "router",
    tone: "muted",
    head: join([loaded ? `playbook ${type}` : "no playbook", data.pinned && "pinned"]),
    details: details([
      typeof data.boundary === "boolean" && detail("new task", data.boundary ? "yes" : "no"),
    ]),
  };
}

/** "destructive noul 0.08" per answer; a choice is stored as an index, never its label. */
function answerLines(answers) {
  if (!answers || typeof answers !== "object") return [];
  const lines = [];
  for (const [id, answer] of Object.entries(answers)) {
    if (!answer || typeof answer !== "object") continue;
    const parts = [];
    for (const key of ["noul", "score", "confidence"]) {
      const value = fixed(answer[key]);
      if (value !== null) parts.push(`${key} ${value}`);
    }
    if (Number.isInteger(answer.choice)) parts.push(`choice #${answer.choice}`);
    if (parts.length) lines.push(`${clean(id)}: ${parts.join(", ")}`);
  }
  return lines;
}

/** The one number per answer that reads as the judgement: "destructive 0.08". */
function answerSummary(answers) {
  if (!answers || typeof answers !== "object") return null;
  const parts = [];
  for (const [id, answer] of Object.entries(answers)) {
    const value = fixed(answer?.noul ?? answer?.score);
    if (value !== null) parts.push(`${clean(id)} ${value}`);
    else if (Number.isInteger(answer?.choice)) parts.push(`${clean(id)} #${answer.choice}`);
  }
  return parts.length ? parts.join(", ") : null;
}

// Judges whose answer decides something you see: guardrail approves or blocks a
// tool call, done-gate decides whether a "done" claim needs checking. Their
// answered calls draw by default; other features' routine answers do not.
const JUDGES = new Set(["guardrail", "done-gate"]);

function jevDecision(data, mode) {
  const ok = data.outcome === "ok";
  const feature = clean(data.feature) || "jev";
  if (ok && !data.modelDrift && !JUDGES.has(feature) && mode !== "all") return null;
  let state;
  if (ok) state = answerSummary(data.answers) ?? "answered";
  else {
    const status = Number.isInteger(data.status) ? ` (HTTP ${data.status})` : "";
    state = `failed: ${clean(data.errorClass ?? data.outcome) || "unknown"}${status}`;
  }
  const questions = Array.isArray(data.questions)
    ? data.questions.map((item) => `${clean(item?.id)} (${clean(item?.kind)})`).join(", ")
    : null;
  let tone = "error";
  if (ok) tone = data.modelDrift ? "warning" : "muted";
  return {
    tag: "jev",
    tone,
    head: join([
      ok ? `${feature} · ${state}` : `${feature} ${state}`,
      !ok && ms(data.latencyMs),
      data.modelDrift && `model drift: ${clean(data.model)}`,
    ]),
    details: details([
      detail("model", data.model),
      data.requestedModel !== data.model && detail("requested", data.requestedModel),
      data.modelDrift && detail("tuned on", data.tunedModel),
      detail("transport", data.transport),
      ok && detail("answered in", ms(data.latencyMs)),
      detail("questions", questions),
      ...answerLines(data.answers),
      number(data.redactions) !== null && detail("secrets redacted", data.redactions),
      number(data.privacyRedactions) !== null &&
        detail("private values redacted", data.privacyRedactions),
    ]),
  };
}

const VERDICT_TONE = { verified: "success", failed: "error" };

function verifierVerdict(data) {
  const verdict = clean(data.verdict) || "unreadable";
  const head = shortSha(clean(data.head));
  return {
    tag: "verifier",
    tone: VERDICT_TONE[verdict] ?? "warning",
    head: join([verdict, head && `at ${head}`]),
    details: details([
      detail("patch id", shortSha(clean(data.patchId)) || null),
      detail("base", data.base),
      detail("run", data.id),
      detail("at", data.at),
    ]),
  };
}

const COACH_TONE = { rewritten: "success", "rewritten-confirmed": "success" };

// The entry stores the prompt as written, the candidate, the placed text, a
// repository probe and the files read. None of that is printed: the row says
// what happened, not what was said.
function promptCoachDecision(data) {
  const action = clean(data.action) || "unknown";
  const intent = fixed(data.intentProbability);
  return {
    tag: "prompt-coach",
    tone: COACH_TONE[action] ?? (data.rewriteError || data.intentError ? "warning" : "muted"),
    head: join([action, intent && `intent ${intent}`, data.model && clean(data.model)]),
    details: details([
      typeof data.concise === "boolean" && detail("concise style", data.concise ? "yes" : "no"),
      typeof data.subscription === "boolean" &&
        detail("subscription", data.subscription ? "yes" : "no"),
      Array.isArray(data.filesRead) && detail("files read", data.filesRead.length),
      data.intentError && "intent check failed",
      data.rewriteError && "rewrite failed",
    ]),
  };
}

function recoverNote(data) {
  const raw = typeof data.text === "string" ? data.text.trim() : "";
  if (!raw) return { tag: "recover", tone: "warning", head: "cut off mid-turn", details: [] };
  const cutoff = raw.match(/Finished:\s*(.+?)\.\s*May have partly run:\s*(.+?)\./i);
  if (cutoff) {
    const finished = cutoff[1].trim();
    const partial = cutoff[2].trim();
    return {
      tag: "recover",
      tone: "warning",
      head: join([
        "cut off mid-turn",
        partial.toLowerCase() !== "none" && `partial: ${clean(partial)}`,
        finished.toLowerCase() !== "none" && `finished: ${clean(finished)}`,
      ]),
      details: details([
        detail("finished", finished),
        detail("may have partly run", partial),
        "check the current state before repeating",
      ]),
    };
  }
  const closed = raw.match(/recovery journal is (missing|unreadable)/i);
  if (closed) {
    return {
      tag: "recover",
      tone: "warning",
      head: `cut off mid-turn · recovery journal ${closed[1].toLowerCase()}`,
      details: ["check the current state before repeating"],
    };
  }
  return { tag: "recover", tone: "warning", head: clean(raw), details: [] };
}

const ROWS = {
  [ROUTER_DECISION]: routerDecision,
  [ROUTER_PLAYBOOK]: routerPlaybook,
  [JEV_DECISION]: jevDecision,
  [VERDICT_ENTRY]: verifierVerdict,
  [PROMPT_COACH_DECISION]: promptCoachDecision,
  [RECOVER_NOTE]: recoverNote,
};

/**
 * The row for one entry, or null when it should not be drawn.
 * `{ tag, tone, head, details }`: tag and head make the collapsed line.
 */
export function rowFor(customType, data, mode = "changes") {
  if (mode === "off") return null;
  const build = ROWS[customType];
  if (!build || !data || typeof data !== "object") return null;
  return build(data, mode);
}

/** The terminal lines for a row: one when collapsed, the details below it when expanded. */
export function rowLines(row, { expanded = false, width = 80, theme, truncate }) {
  const paint = (color, text) => (typeof theme?.fg === "function" ? theme.fg(color, text) : text);
  const fit = (text) => (typeof truncate === "function" ? truncate(text, width) : text);
  const lines = [fit(` ${paint("accent", row.tag)} ${paint(row.tone, row.head)}`)];
  if (expanded) for (const line of row.details) lines.push(fit(`   ${paint("dim", line)}`));
  return lines;
}

const VALID_MODES = new Set(["changes", "all", "off"]);

/**
 * Register a renderer for each entry type and the `/decisions` toggle command.
 * A renderer returns undefined when there is no row, which pi treats as nothing
 * to draw. `truncateToWidth` comes from the host's pi-tui, injected so this
 * module stays testable.
 */
export function installDecisionRows(
  pi,
  { truncateToWidth, ctx: initialCtx } = {},
  env = process.env,
) {
  let mode = loadPackageSettings("decisionRows", { env, ctx: initialCtx }).mode;
  let userOverride = false;
  if (typeof pi?.registerEntryRenderer !== "function") return false;
  let registered = false;
  const ensureRenderers = () => {
    if (registered) return;
    registered = true;
    for (const customType of ENTRY_TYPES) {
      pi.registerEntryRenderer(customType, (entry, options, theme) => {
        const row = rowFor(customType, entry?.data, mode);
        if (!row) return undefined;
        const expanded = Boolean(options?.expanded);
        return {
          render: (width) => rowLines(row, { expanded, width, theme, truncate: truncateToWidth }),
          invalidate() {},
        };
      });
    }
  };
  if (typeof pi.on === "function") {
    pi.on("session_start", (_event, ctx) => {
      if (!userOverride) {
        mode = loadPackageSettings("decisionRows", { env, ctx }).mode;
        if (mode !== "off") ensureRenderers();
      }
    });
  }
  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("decisions", {
      description: "Toggle decision row visibility: /decisions [changes|all|off|status]",
      handler: async (args, ctx) => {
        const sub = String(args ?? "")
          .trim()
          .toLowerCase();
        if (!sub || sub === "status") {
          ctx?.ui?.notify?.(`decision-rows: mode is ${mode}`, "info");
          return;
        }
        if (VALID_MODES.has(sub)) {
          userOverride = true;
          mode = sub;
          if (mode !== "off") ensureRenderers();
          ctx?.ui?.notify?.(`decision-rows: mode set to ${mode}`, "info");
          return;
        }
        ctx?.ui?.notify?.("Usage: /decisions [changes|all|off|status]", "warning");
      },
    });
  }
  if (mode === "off") return false;
  ensureRenderers();
  return true;
}
