// draft-proposals.mjs — build proposal prompts for /design-principles draft
// and /project-goals draft. Proposals write only to .pi/runs/, never to
// .pi/principles.md or .pi/goals.json.

import { existsSync } from "node:fs";
import path from "node:path";

const PRINCIPLES_DRAFT_REL = ".pi/runs/principles-draft.md";
const GOALS_DRAFT_REL = ".pi/runs/goals-draft.json";

const CANDIDATE_SOURCES = [
  "AGENTS.md",
  path.join(".pi", "runs", "decisions.tsv"),
  path.join(".pi", "principles.md"),
  path.join(".pi", "goals.json"),
];

/** Return relative paths of existing real project sources to inspect when drafting proposals. */
export function collectDraftSources(cwd) {
  return CANDIDATE_SOURCES.filter((rel) => existsSync(path.join(cwd, rel)));
}

/** Build the task message for /design-principles draft. */
export function buildDraftPrinciplesPrompt({ cwd, sources = [] }) {
  const sourceList =
    sources.length > 0
      ? sources.map((s) => `- ${s}`).join("\n")
      : "- (none found in workspace; inspect git log and repository conventions)";
  return [
    "Draft a proposal for project design principles.",
    `Working directory: ${cwd}`,
    `Write the proposal ONLY to ${PRINCIPLES_DRAFT_REL}.`,
    "Do not create or edit .pi/principles.md.",
    "",
    "Workspace sources to mine (decision_log rows, AGENTS.md):",
    sourceList,
    "Also mine real user corrections via /mine (scripts/mine-transcripts.mjs) and",
    "quality-feedback custom entries in past session transcripts.",
    "",
    "Format each proposed principle as a markdown list item with a stable id (P1, P2, ...),",
    "tag hard invariants with [hard invariant], and include optional 'instead of ...' and",
    "'enforced by ...' clauses where backed by repository evidence. Leave durable judgement",
    "as prose and flag intent gaps with [ASK USER] instead of guessing.",
  ].join("\n");
}

/** Build the task message for /project-goals draft. */
export function buildDraftGoalsPrompt({ cwd, sources = [] }) {
  const sourceList =
    sources.length > 0
      ? sources.map((s) => `- ${s}`).join("\n")
      : "- (none found in workspace; inspect package.json scripts and CI checks)";
  return [
    "Draft a proposal for measurable project goals.",
    `Working directory: ${cwd}`,
    `Write the proposal ONLY to ${GOALS_DRAFT_REL}.`,
    "Do not create or edit .pi/goals.json.",
    "",
    "Workspace sources to mine (decision_log rows, AGENTS.md):",
    sourceList,
    "Also mine real user corrections via /mine (scripts/mine-transcripts.mjs) and",
    "quality-feedback custom entries in past session transcripts.",
    "",
    "Follow https://pi-extensions.mattriley.tools/schemas/goals.schema.json (version 1,",
    "goals array with id G1/G2..., subsystem, goal, priority, measure {command, direction,",
    "bar, unit}, verification). Every measure.command must emit one uncached JSON counter",
    "line ({ completed, cached: 0, value }). Mark uncertain bars with [ASK USER] in your reply.",
  ].join("\n");
}
