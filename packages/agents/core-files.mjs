// core-files.mjs — trust-gated loaders and validators for .pi/principles.md
// and .pi/goals.json. Never creates or edits either file.

import { readFileSync } from "node:fs";
import path from "node:path";

import { GOALS_FILENAME, validateGoals } from "../../shared/goals-schema.mjs";
import { isProjectTrusted } from "../../shared/package-settings.mjs";

const PRINCIPLES_FILENAME = "principles.md";
const LIST_ITEM_RE = /^\s*[-*]\s+(.+)$/;
const PRINCIPLE_ID_RE = /^(?:\*\*(P[1-9]\d*)\*\*|\[(P[1-9]\d*)\]|(P[1-9]\d*))\s*(.*)$/;
const HARD_INVARIANT_RE = /\[hard[- ]invariant\]/i;
const INSTEAD_OF_RE = /\binstead of\s+((?:[^;\n)]|\.(?!\s|$))+)/i;
const ENFORCED_BY_RE = /\b(?:enforced by|check:)\s*([^;)\n]+)/i;

function principlesPath(cwd) {
  return path.join(cwd, ".pi", PRINCIPLES_FILENAME);
}

function goalsPath(cwd) {
  return path.join(cwd, ".pi", GOALS_FILENAME);
}

/**
 * Parse and validate .pi/principles.md content.
 * Each markdown list item must begin with a unique stable id (P1, P2, ...).
 * Tagging an item with `[hard invariant]` marks it as a hard invariant.
 */
export function parsePrinciplesMarkdown(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const principles = [];
  const errors = [];
  const seenIds = new Set();
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const itemMatch = LIST_ITEM_RE.exec(raw);
    if (!itemMatch) continue;

    const lineNo = i + 1;
    const body = itemMatch[1].trim();
    const idMatch = PRINCIPLE_ID_RE.exec(body);
    if (!idMatch) {
      errors.push(`line ${lineNo}: principle list item is missing a stable id (expected P<n>)`);
      continue;
    }

    const id = idMatch[1] || idMatch[2] || idMatch[3];
    let remainder = idMatch[4].trim();
    const hardInvariant = HARD_INVARIANT_RE.test(remainder);
    remainder = remainder.replace(HARD_INVARIANT_RE, "").trim();
    remainder = remainder.replace(/^[:\-–—]+\s*/, "").trim();

    if (seenIds.has(id)) {
      errors.push(`line ${lineNo}: duplicate principle id "${id}"`);
      continue;
    }
    seenIds.add(id);

    if (!remainder) {
      errors.push(`line ${lineNo}: principle "${id}" has an empty statement`);
      continue;
    }

    const insteadMatch = INSTEAD_OF_RE.exec(remainder);
    const enforcedMatch = ENFORCED_BY_RE.exec(remainder);

    principles.push({
      id,
      line: lineNo,
      text: remainder,
      hardInvariant,
      insteadOf: insteadMatch ? insteadMatch[1].trim() : null,
      enforcedBy: enforcedMatch ? enforcedMatch[1].trim() : null,
    });
  }

  if (principles.length === 0 && errors.length === 0) {
    errors.push(
      "principles.md: no principles found (expected list items with stable ids P1, P2, ...)",
    );
  }

  return {
    ok: errors.length === 0,
    principles,
    errors,
  };
}

/** Validate a parsed goals object against the canonical goals schema. */
export function validateGoalsDocument(raw) {
  return validateGoals(raw);
}

/** Load and validate .pi/principles.md only when the project is trusted. */
export function loadPrinciples(cwd, ctx) {
  const file = principlesPath(cwd);
  if (!isProjectTrusted(ctx)) {
    return {
      ok: false,
      untrusted: true,
      path: file,
      principles: [],
      errors: ["Project is not trusted; refusing to read .pi/principles.md."],
    };
  }

  let content;
  try {
    content = readFileSync(file, "utf8");
  } catch (error) {
    const reason =
      error && error.code === "ENOENT"
        ? ".pi/principles.md does not exist"
        : `could not read .pi/principles.md: ${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, untrusted: false, path: file, principles: [], errors: [reason] };
  }

  const parsed = parsePrinciplesMarkdown(content);
  return {
    ok: parsed.ok,
    untrusted: false,
    path: file,
    principles: parsed.principles,
    errors: parsed.errors,
  };
}

/** Load and validate .pi/goals.json only when the project is trusted. */
export function loadGoals(cwd, ctx) {
  const file = goalsPath(cwd);
  if (!isProjectTrusted(ctx)) {
    return {
      ok: false,
      untrusted: true,
      path: file,
      goals: [],
      errors: ["Project is not trusted; refusing to read .pi/goals.json."],
    };
  }

  let rawText;
  try {
    rawText = readFileSync(file, "utf8");
  } catch (error) {
    const reason =
      error && error.code === "ENOENT"
        ? ".pi/goals.json does not exist"
        : `could not read .pi/goals.json: ${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, untrusted: false, path: file, goals: [], errors: [reason] };
  }

  let parsedJson;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    return {
      ok: false,
      untrusted: false,
      path: file,
      goals: [],
      errors: [
        `.pi/goals.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  const validated = validateGoalsDocument(parsedJson);
  return {
    ok: validated.ok,
    untrusted: false,
    path: file,
    goals: validated.goals,
    errors: validated.errors,
  };
}

/** Format a human-readable report for /design-principles. */
export function formatPrinciplesReport(result) {
  const lines = [`Design principles (${result.path}):`];
  for (const p of result.principles) {
    const tag = p.hardInvariant ? " [hard invariant]" : "";
    lines.push(`- ${p.id}${tag}: ${p.text}`);
  }
  if (result.ok) {
    lines.push(`Validation: OK (${result.principles.length} principle(s))`);
  } else {
    lines.push("Validation: FAILED");
    for (const err of result.errors) lines.push(`  - ${err}`);
  }
  return lines.join("\n");
}

/** Format a human-readable report for /project-goals. */
export function formatGoalsReport(result) {
  const lines = [`Project goals (${result.path}):`];
  for (const g of result.goals) {
    const op = g.measure.direction === "lower" ? "<=" : ">=";
    lines.push(
      `- ${g.id} [priority ${g.priority} · ${g.subsystem}]: ${g.goal} (bar ${op} ${g.measure.bar} ${g.measure.unit}; measure: ${g.measure.command}; verify: ${g.verification})`,
    );
  }
  if (result.ok) {
    lines.push(`Validation: OK (${result.goals.length} goal(s))`);
  } else {
    lines.push("Validation: FAILED");
    for (const err of result.errors) lines.push(`  - ${err}`);
  }
  return lines.join("\n");
}
