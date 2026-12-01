// task-state.mjs — process-wide task/plan state shared across pi extensions,
// plus pure helpers for preserving delegated-task handoff blocks in .pi/PLAN.md.
//
// Like mode-flags.mjs and evidence-state.mjs, this module is a strict leaf in
// shared/ so independent packages (plan-mode, safe-compact, etc.) coordinate
// through one cached module instance without importing each other.

const DELEGATED_START = "<!-- delegated-task:start -->";
const DELEGATED_END = "<!-- delegated-task:end -->";

const DEFAULT_STATE = Object.freeze({
  planPath: null,
  planApproved: false,
  planMode: false,
  objective: null,
});

const KNOWN_KEYS = Object.keys(DEFAULT_STATE);

const state = { ...DEFAULT_STATE };

function normalizeText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Return a shallow snapshot of the current process-wide task state. */
export function getTaskState() {
  return { ...state };
}

/** Merge known fields from `patch` into the process-wide task state and return the snapshot. */
export function setTaskState(patch) {
  if (!patch || typeof patch !== "object") return getTaskState();
  if (Object.hasOwn(patch, "planPath")) state.planPath = normalizeText(patch.planPath);
  if (Object.hasOwn(patch, "planApproved")) state.planApproved = Boolean(patch.planApproved);
  if (Object.hasOwn(patch, "planMode")) state.planMode = Boolean(patch.planMode);
  if (Object.hasOwn(patch, "objective")) state.objective = normalizeText(patch.objective);
  return getTaskState();
}

/** Reset all task state fields, or only the named keys when `keys` is given. */
export function clearTaskState(keys) {
  if (keys === undefined || keys === null) {
    Object.assign(state, DEFAULT_STATE);
    return getTaskState();
  }
  const list = Array.isArray(keys) ? keys : [keys];
  for (const key of list) {
    if (KNOWN_KEYS.includes(key)) {
      state[key] = DEFAULT_STATE[key];
    }
  }
  return getTaskState();
}

/**
 * Extract the single bounded `<!-- delegated-task:start -->...<!-- delegated-task:end -->`
 * block from `markdown`, or return `null` when absent or ambiguous (missing close
 * marker, inverted order, or duplicate markers).
 */
export function extractDelegatedSection(markdown) {
  if (typeof markdown !== "string" || !markdown) return null;
  const startIdx = markdown.indexOf(DELEGATED_START);
  if (startIdx === -1) return null;
  if (markdown.indexOf(DELEGATED_START, startIdx + DELEGATED_START.length) !== -1) {
    return null;
  }
  const endIdx = markdown.indexOf(DELEGATED_END);
  if (endIdx === -1 || endIdx < startIdx) return null;
  if (markdown.indexOf(DELEGATED_END, endIdx + DELEGATED_END.length) !== -1) {
    return null;
  }
  return markdown.slice(startIdx, endIdx + DELEGATED_END.length);
}

/**
 * Preserve an existing `<!-- delegated-task:start -->...<!-- delegated-task:end -->`
 * block when rewriting a plan file. Returns `newPlan` unchanged when no valid
 * delegated block exists in `existingFileContent` or when `newPlan` already
 * contains one.
 */
export function mergePlanWithDelegated(newPlan, existingFileContent) {
  const next = typeof newPlan === "string" ? newPlan : "";
  if (extractDelegatedSection(next)) return next;
  const delegated = extractDelegatedSection(existingFileContent);
  if (!delegated) return next;
  const base = next.trimEnd();
  return base ? `${base}\n\n${delegated}\n` : `${delegated}\n`;
}

/**
 * Format a concise 1-3 line summary of active task/plan state for compaction
 * handoffs, or return `null` when no task state is active.
 */
export function formatTaskStateHint(taskState) {
  if (!taskState || typeof taskState !== "object") return null;
  const planPath = normalizeText(taskState.planPath);
  const planApproved = Boolean(taskState.planApproved);
  const planMode = Boolean(taskState.planMode);
  const objective = normalizeText(taskState.objective);

  if (!planPath && !planApproved && !planMode && !objective) return null;

  const lines = [];
  if (planMode) {
    if (planPath) {
      lines.push(
        `Plan mode: active (read-only) — plan file: ${planPath} (${planApproved ? "approved" : "unapproved"})`,
      );
    } else {
      lines.push("Plan mode: active (read-only) — no plan file written yet");
    }
  } else if (planPath) {
    lines.push(
      `Active plan: ${planPath} (${planApproved ? "approved — implementing" : "unapproved"})`,
    );
  } else if (planApproved) {
    lines.push("Plan status: approved");
  }

  if (objective) {
    const oneLine = objective.replace(/\s+/g, " ");
    lines.push(`Objective: ${oneLine}`);
  }

  return lines.length > 0 ? lines.join("\n") : null;
}
