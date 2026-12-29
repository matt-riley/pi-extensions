// child-brief.mjs — pass relevant principle and goal ids + text in a subagent
// brief's Context section when /empirical-research delegates. Children receive
// nothing otherwise.

function matchRelevantIds(taskText, principles, goals) {
  const text = String(taskText ?? "");
  const lower = text.toLowerCase();

  const pIds = principles.filter((p) => new RegExp(`\\b${p.id}\\b`).test(text)).map((p) => p.id);
  const gIds = goals
    .filter(
      (g) =>
        new RegExp(`\\b${g.id}\\b`).test(text) ||
        (g.subsystem && lower.includes(g.subsystem.toLowerCase())),
    )
    .map((g) => g.id);

  // If no principle id was explicitly named, pass hard invariants when any goal matched.
  let finalPIds = pIds;
  if (finalPIds.length === 0 && gIds.length > 0) {
    finalPIds = principles.filter((p) => p.hardInvariant).map((p) => p.id);
  }

  return { relevantPrincipleIds: finalPIds, relevantGoalIds: gIds };
}

/**
 * Build a `## Context` block containing only the selected principle and goal ids
 * and their text. Returns "" if no ids match so children get nothing otherwise.
 */
function buildSubagentContextBlock({
  principles = [],
  goals = [],
  relevantPrincipleIds = [],
  relevantGoalIds = [],
} = {}) {
  const pSet = new Set(relevantPrincipleIds);
  const gSet = new Set(relevantGoalIds);
  const selectedPrinciples = principles.filter((p) => pSet.has(p.id));
  const selectedGoals = goals.filter((g) => gSet.has(g.id));

  if (selectedPrinciples.length === 0 && selectedGoals.length === 0) {
    return "";
  }

  const lines = ["## Context", ""];
  if (selectedPrinciples.length > 0) {
    lines.push("Relevant design principles:");
    for (const p of selectedPrinciples) {
      const tag = p.hardInvariant ? " [hard invariant]" : "";
      lines.push(`- ${p.id}${tag}: ${p.text}`);
    }
  }
  if (selectedGoals.length > 0) {
    if (selectedPrinciples.length > 0) lines.push("");
    lines.push("Relevant project goals:");
    for (const g of selectedGoals) {
      const op = g.measure.direction === "lower" ? "<=" : ">=";
      lines.push(
        `- ${g.id} (priority ${g.priority}, ${g.subsystem}): ${g.goal} [bar ${op} ${g.measure.bar} ${g.measure.unit}]`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * Append a `## Context` block with relevant principle/goal ids and text to a
 * subagent task brief during /empirical-research. Leaves the task unchanged if
 * no principles/goals match or if Context is already present.
 */
export function injectSubagentContext(taskText, { principles = [], goals = [] } = {}) {
  const text = String(taskText ?? "");
  if (
    text.includes("## Context\n\nRelevant design principles:") ||
    text.includes("## Context\n\nRelevant project goals:")
  ) {
    return text;
  }
  const { relevantPrincipleIds, relevantGoalIds } = matchRelevantIds(text, principles, goals);
  const block = buildSubagentContextBlock({
    principles,
    goals,
    relevantPrincipleIds,
    relevantGoalIds,
  });
  return block ? `${text}\n\n${block}` : text;
}
