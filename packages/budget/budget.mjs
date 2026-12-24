// budget.mjs — pure configuration, usage accounting, and budget checks.
//
// Plain .mjs so node --test covers every rule directly. Off by default: no cap
// is active until configured via PI_BUDGET_MAX_* or /budget.

import { positiveInteger, positiveNumber } from "../../shared/env-flag.mjs";
import { loadPackageSettings } from "../../shared/package-settings.mjs";

export const CHOICE_BUMP = "Continue (+50% cap)";
export const CHOICE_BYPASS = "Continue (disable cap for this run)";
const CHOICE_STOP = "Stop here";
export const BUDGET_CHOICES = [CHOICE_BUMP, CHOICE_BYPASS, CHOICE_STOP];

export const BUDGET_USAGE =
  "Usage: /budget [status | off | reset | --max-turns N --max-cost USD --max-tokens N]";

const CLEAR_WORDS = new Set(["off", "none"]);

function isValidNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function stripDollar(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed.startsWith("$") ? trimmed.slice(1).trim() : trimmed;
}

function parseCostValue(raw) {
  return positiveNumber(stripDollar(raw), null);
}

function parseBudgetEnv(env = process.env, options = {}) {
  const settings = loadPackageSettings("budget", { ...options, env });
  return {
    maxTurns: settings.maxTurns,
    maxCost: settings.maxCost,
    maxTokens: settings.maxTokens,
  };
}

export function createBudgetState(env = process.env, options = {}) {
  const caps = parseBudgetEnv(env, options);
  return {
    caps: { ...caps },
    runCaps: { ...caps },
    run: { turns: 0, tokens: 0, cost: 0 },
    session: { turns: 0, tokens: 0, cost: 0 },
    bypassedForRun: false,
    turnUsageRecorded: false,
    countedBranchMessages: 0,
  };
}

function effectiveCaps(state) {
  return state?.runCaps ?? state?.caps ?? { maxTurns: null, maxCost: null, maxTokens: null };
}

function hasActiveCaps(state) {
  const caps = effectiveCaps(state);
  return caps.maxTurns != null || caps.maxCost != null || caps.maxTokens != null;
}

export function parseBudgetArgs(args = "") {
  const trimmed = String(args ?? "").trim();
  if (!trimmed) return { kind: "status" };

  const tokens = trimmed.split(/\s+/);
  if (tokens.length === 1) {
    const word = tokens[0].toLowerCase();
    if (word === "status") return { kind: "status" };
    if (word === "off" || word === "disable") return { kind: "off" };
    if (word === "reset") return { kind: "reset" };
    if (word === "help" || word === "--help" || word === "-h") return { kind: "help" };
  }

  const caps = {};
  let sawFlag = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    let flag = token;
    let value;
    const eqIndex = token.indexOf("=");
    if (eqIndex !== -1) {
      flag = token.slice(0, eqIndex);
      value = token.slice(eqIndex + 1);
    } else {
      value = tokens[i + 1];
    }

    const lowerFlag = flag.toLowerCase();
    if (lowerFlag !== "--max-turns" && lowerFlag !== "--max-cost" && lowerFlag !== "--max-tokens") {
      return { kind: "error", message: `Unknown /budget option: ${token}` };
    }

    if (eqIndex === -1) {
      if (value === undefined || value.startsWith("--")) {
        return { kind: "error", message: `${lowerFlag} requires a value.` };
      }
      i += 1;
    } else if (!value) {
      return { kind: "error", message: `${lowerFlag} requires a value.` };
    }

    sawFlag = true;
    const lowerVal = value.trim().toLowerCase();
    if (CLEAR_WORDS.has(lowerVal)) {
      if (lowerFlag === "--max-turns") caps.maxTurns = null;
      else if (lowerFlag === "--max-cost") caps.maxCost = null;
      else caps.maxTokens = null;
      continue;
    }

    if (lowerFlag === "--max-turns") {
      const parsed = positiveInteger(value, null);
      if (parsed === null) {
        return {
          kind: "error",
          message: `--max-turns must be a positive integer (got "${value}").`,
        };
      }
      caps.maxTurns = parsed;
    } else if (lowerFlag === "--max-cost") {
      const parsed = parseCostValue(value);
      if (parsed === null) {
        return {
          kind: "error",
          message: `--max-cost must be a positive USD number (got "${value}").`,
        };
      }
      caps.maxCost = parsed;
    } else {
      const parsed = positiveInteger(value, null);
      if (parsed === null) {
        return {
          kind: "error",
          message: `--max-tokens must be a positive integer (got "${value}").`,
        };
      }
      caps.maxTokens = parsed;
    }
  }

  if (!sawFlag) return { kind: "status" };
  return { kind: "set", caps };
}

export function applyBudgetCaps(state, patch) {
  if (!patch) return state;
  for (const key of ["maxTurns", "maxCost", "maxTokens"]) {
    if (Object.hasOwn(patch, key)) {
      state.caps[key] = patch[key];
      state.runCaps[key] = patch[key];
    }
  }
  state.bypassedForRun = false;
  return state;
}

export function disableBudget(state) {
  state.caps = { maxTurns: null, maxCost: null, maxTokens: null };
  state.runCaps = { maxTurns: null, maxCost: null, maxTokens: null };
  state.bypassedForRun = false;
  return state;
}

export function resetRun(state) {
  state.run = { turns: 0, tokens: 0, cost: 0 };
  state.runCaps = { ...state.caps };
  state.bypassedForRun = false;
  state.turnUsageRecorded = false;
  return state;
}

function extractUsage(source) {
  const usage =
    source?.message?.usage ??
    (source?.usage && typeof source.usage === "object" ? source.usage : source);
  if (!usage || typeof usage !== "object") {
    return { tokens: 0, cost: 0, hasUsage: false };
  }

  let tokens = 0;
  let hasTokens = false;
  if (isValidNumber(usage.totalTokens)) {
    tokens = usage.totalTokens;
    hasTokens = true;
  } else if (isValidNumber(usage.total_tokens)) {
    tokens = usage.total_tokens;
    hasTokens = true;
  } else {
    for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
      if (isValidNumber(usage[key])) {
        tokens += usage[key];
        hasTokens = true;
      }
    }
    if (!hasTokens) {
      for (const key of ["prompt_tokens", "completion_tokens"]) {
        if (isValidNumber(usage[key])) {
          tokens += usage[key];
          hasTokens = true;
        }
      }
    }
  }

  let cost = 0;
  let hasCost = false;
  if (isValidNumber(usage.cost?.total)) {
    cost = usage.cost.total;
    hasCost = true;
  } else if (isValidNumber(usage.cost)) {
    cost = usage.cost;
    hasCost = true;
  }

  return { tokens, cost, hasUsage: hasTokens || hasCost };
}

function assistantMessagesFromBranch(entries) {
  if (!Array.isArray(entries)) return [];
  const messages = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "message" && entry.message?.role === "assistant") {
      messages.push(entry.message);
    } else if (entry.role === "assistant") {
      messages.push(entry);
    }
  }
  return messages;
}

function addUsage(state, usage) {
  if (!usage?.hasUsage) return false;
  state.run.tokens += usage.tokens;
  state.run.cost += usage.cost;
  state.session.tokens += usage.tokens;
  state.session.cost += usage.cost;
  return true;
}

export function resetSession(state, branchEntries) {
  resetRun(state);
  const messages = assistantMessagesFromBranch(branchEntries);
  let tokens = 0;
  let cost = 0;
  for (const message of messages) {
    const usage = extractUsage(message);
    if (usage.hasUsage) {
      tokens += usage.tokens;
      cost += usage.cost;
    }
  }
  state.session = { turns: messages.length, tokens, cost };
  state.countedBranchMessages = messages.length;
  return state;
}

export function recordMessageEnd(state, event) {
  if (event?.message?.role !== "assistant") return false;
  const usage = extractUsage(event.message);
  if (!usage.hasUsage) return false;
  addUsage(state, usage);
  state.turnUsageRecorded = true;
  return true;
}

export function recordTurnEnd(state, event, branchEntries) {
  state.run.turns += 1;
  state.session.turns += 1;

  const branchMessages = Array.isArray(branchEntries)
    ? assistantMessagesFromBranch(branchEntries)
    : null;

  if (!state.turnUsageRecorded) {
    const direct = extractUsage(event);
    if (direct.hasUsage) {
      addUsage(state, direct);
    } else if (branchMessages && branchMessages.length > state.countedBranchMessages) {
      for (const message of branchMessages.slice(state.countedBranchMessages)) {
        addUsage(state, extractUsage(message));
      }
    }
  }

  if (branchMessages) {
    state.countedBranchMessages = branchMessages.length;
  }
  state.turnUsageRecorded = false;
  return state;
}

function formatTokens(count) {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) {
    const millions = count / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}m`;
  }
  if (count >= 1_000) {
    const thousands = count / 1_000;
    return `${thousands >= 100 ? Math.round(thousands) : Number(thousands.toFixed(1))}k`;
  }
  return String(Math.round(count));
}

function formatCost(amount) {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

export function checkBudget(state) {
  if (state?.bypassedForRun) return { exceeded: false };
  const caps = effectiveCaps(state);
  const run = state?.run ?? { turns: 0, tokens: 0, cost: 0 };

  if (caps.maxTurns != null && run.turns >= caps.maxTurns) {
    return {
      exceeded: true,
      kind: "turns",
      current: run.turns,
      limit: caps.maxTurns,
      summary: `Turn budget reached (${run.turns}/${caps.maxTurns} turns)`,
    };
  }
  if (caps.maxTokens != null && run.tokens >= caps.maxTokens) {
    return {
      exceeded: true,
      kind: "tokens",
      current: run.tokens,
      limit: caps.maxTokens,
      summary: `Token budget reached (${formatTokens(run.tokens)}/${formatTokens(caps.maxTokens)} tokens)`,
    };
  }
  if (caps.maxCost != null && run.cost >= caps.maxCost) {
    return {
      exceeded: true,
      kind: "cost",
      current: run.cost,
      limit: caps.maxCost,
      summary: `Cost budget reached (${formatCost(run.cost)}/${formatCost(caps.maxCost)})`,
    };
  }
  return { exceeded: false };
}

export function bumpBudget(state, kind) {
  if (!state.runCaps) state.runCaps = { ...state.caps };
  if (kind === "turns") {
    const base = Math.max(state.runCaps.maxTurns ?? 0, state.run?.turns ?? 0);
    const next = Math.max(base + 1, Math.ceil(base * 1.5));
    state.runCaps.maxTurns = next;
    return next;
  }
  if (kind === "tokens") {
    const base = Math.max(state.runCaps.maxTokens ?? 0, state.run?.tokens ?? 0);
    const next = Math.max(base + 1, Math.ceil(base * 1.5));
    state.runCaps.maxTokens = next;
    return next;
  }
  if (kind === "cost") {
    const base = Math.max(state.runCaps.maxCost ?? 0, state.run?.cost ?? 0);
    const raw = base * 1.5;
    const next = raw >= 0.0001 ? Number(raw.toFixed(4)) : raw;
    state.runCaps.maxCost = next;
    return next;
  }
  return null;
}

export function bypassBudgetForRun(state) {
  state.bypassedForRun = true;
  return state;
}

export function formatBudgetStatus(state) {
  if (!hasActiveCaps(state)) return undefined;
  if (state.bypassedForRun) return "budget: bypassed (this run)";

  const caps = effectiveCaps(state);
  const run = state.run ?? { turns: 0, tokens: 0, cost: 0 };
  const parts = [];
  if (caps.maxTurns != null) parts.push(`${run.turns}/${caps.maxTurns}t`);
  if (caps.maxTokens != null)
    parts.push(`${formatTokens(run.tokens)}/${formatTokens(caps.maxTokens)} tok`);
  if (caps.maxCost != null) parts.push(`${formatCost(run.cost)}/${formatCost(caps.maxCost)}`);
  return `budget: ${parts.join(" · ")}`;
}

function formatCapsLine(caps) {
  const parts = [];
  if (caps.maxTurns != null) parts.push(`turns=${caps.maxTurns}`);
  if (caps.maxTokens != null) parts.push(`tokens=${formatTokens(caps.maxTokens)}`);
  if (caps.maxCost != null) parts.push(`cost=${formatCost(caps.maxCost)}`);
  return parts.length ? parts.join(" · ") : "none";
}

export function formatBudgetReport(state) {
  const active = hasActiveCaps(state);
  let heading = "Budget: off";
  if (active && state.bypassedForRun) heading = "Budget: bypassed for this run";
  else if (active) heading = "Budget: active";

  const lines = [heading];
  lines.push(`Caps (session): ${formatCapsLine(state.caps)}`);
  if (
    active &&
    (state.runCaps.maxTurns !== state.caps.maxTurns ||
      state.runCaps.maxTokens !== state.caps.maxTokens ||
      state.runCaps.maxCost !== state.caps.maxCost)
  ) {
    lines.push(`Caps (this run): ${formatCapsLine(state.runCaps)}`);
  }
  lines.push(
    `This run: ${state.run.turns} turns · ${formatTokens(state.run.tokens)} tokens · ${formatCost(state.run.cost)}`,
  );
  lines.push(
    `Session: ${state.session.turns} turns · ${formatTokens(state.session.tokens)} tokens · ${formatCost(state.session.cost)}`,
  );
  lines.push(BUDGET_USAGE);
  return lines.join("\n");
}
