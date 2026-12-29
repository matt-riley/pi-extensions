// research-context.mjs — process-local active /empirical-research context so
// subagent children receive relevant principles and goals in their **Context**
// section during /empirical-research, and nothing otherwise.

let current = null;

/** Set the active /empirical-research context while a run is live. */
export function setActiveResearchContext(context) {
  current = context
    ? {
        ask: String(context.ask ?? ""),
        principles: [...(context.principles ?? [])],
        goals: [...(context.goals ?? [])],
      }
    : null;
}

/** Clear the active /empirical-research context when a run ends or interrupts. */
export function clearActiveResearchContext() {
  current = null;
}

/** Read the active /empirical-research context, or null when no run is active. */
export function getActiveResearchContext() {
  return current;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^$()|[\]\\]/g, "\\$&");
}

function hasWord(text, token, flags = "") {
  const trimmed = String(token ?? "").trim();
  if (!trimmed) return false;
  return new RegExp(`\\b${escapeRegExp(trimmed)}\\b`, flags).test(text);
}

function selectRelevant(haystack, principles, goals) {
  const text = String(haystack ?? "");

  const matchedSubsystems = new Set();
  for (const g of goals) {
    if (g.subsystem && hasWord(text, g.subsystem, "i")) {
      matchedSubsystems.add(g.subsystem.toLowerCase());
    }
  }

  const matchedGoals = goals.filter(
    (g) => hasWord(text, g.id) || (g.subsystem && matchedSubsystems.has(g.subsystem.toLowerCase())),
  );

  const matchedPrinciples = principles.filter((p) => {
    if (hasWord(text, p.id)) return true;
    if (p.text && matchedSubsystems.size > 0) {
      for (const sub of matchedSubsystems) {
        if (hasWord(p.text, sub, "i")) return true;
      }
    }
    return false;
  });

  // Always include hard invariants alongside matched principles; fall back to all when none match.
  const selectedPrinciples =
    matchedPrinciples.length > 0
      ? principles.filter((p) => p.hardInvariant || matchedPrinciples.includes(p))
      : principles;
  const selectedGoals = matchedGoals.length > 0 ? matchedGoals : goals;
  return { selectedPrinciples, selectedGoals };
}

function formatBlock(principles, goals) {
  const lines = [];
  if (principles.length > 0) {
    lines.push("Relevant design principles:");
    for (const p of principles) {
      const tag = p.hardInvariant ? " [hard invariant]" : "";
      lines.push(`- ${p.id}${tag}: ${p.text}`);
    }
  }
  if (goals.length > 0) {
    lines.push("Relevant project goals:");
    for (const g of goals) {
      const op = g.measure.direction === "lower" ? "<=" : ">=";
      lines.push(
        `- ${g.id} (priority ${g.priority}, ${g.subsystem}): ${g.goal} [bar ${op} ${g.measure.bar} ${g.measure.unit}]`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * Inject relevant principle and goal ids and text into a subagent brief's
 * `**Context**` section (matching packages/subagents/orchestrate.mjs).
 * Returns the original task unchanged when there are no principles or goals.
 */
export function injectResearchContext(taskText, context) {
  const text = String(taskText ?? "");
  if (!context) return text;
  if (text.includes("Relevant design principles:") || text.includes("Relevant project goals:")) {
    return text;
  }
  const combined = `${context.ask ?? ""}\n${text}`;
  const { selectedPrinciples, selectedGoals } = selectRelevant(
    combined,
    context.principles ?? [],
    context.goals ?? [],
  );
  const block = formatBlock(selectedPrinciples, selectedGoals);
  if (!block) return text;

  const boldContextRe = /(\*{2}Context\*{2}\s*:?[^\n]*\n?)/i;
  if (boldContextRe.test(text)) {
    return text.replace(boldContextRe, (match) => `${match}${block}\n`);
  }
  const headingContextRe = /(^##\s+Context\s*\n)/im;
  if (headingContextRe.test(text)) {
    return text.replace(headingContextRe, (match) => `${match}${block}\n`);
  }
  return `${text}\n\n**Context**\n${block}`;
}
