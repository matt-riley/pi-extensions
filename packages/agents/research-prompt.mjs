// research-prompt.mjs — build the concise /empirical-research task prompt.

/**
 * Build the user message dispatched by /empirical-research <ask>.
 * Points at .pi/principles.md and .pi/goals.json rather than duplicating prose.
 */
export function buildEmpiricalResearchPrompt({ ask, principlesResult, goalsResult, settings }) {
  const principleIds = principlesResult.principles
    .map((p) => `${p.id}${p.hardInvariant ? " [hard invariant]" : ""}: ${p.text}`)
    .join("\n- ");
  const goalIds = goalsResult.goals
    .map((g) => {
      const op = g.measure.direction === "lower" ? "<=" : ">=";
      return `${g.id} (P${g.priority}, ${g.subsystem}): ${g.goal} [bar ${op} ${g.measure.bar} ${g.measure.unit}; measure: ${g.measure.command}; verify: ${g.verification}]`;
    })
    .join("\n- ");

  const experimentPolicy = settings.allowExperiments
    ? [
        `Run the cheapest experiment that could falsify the ask (a throwaway git worktree prototype, measurement, or test; max ${settings.maxWorktrees} worktree(s)).`,
        `Take at least ${settings.sampleRuns} uncached samples (completed > 0, cached: 0) per compared goal; a sample counts only when its whole [min, max] range clears the comparison (no overlap).`,
        `Run each affected goal's verification gate (timeout ${settings.commandTimeoutMs}ms). Background-job evidence counts only when the job completed untouched on the current revision.`,
        "Clean up any throwaway worktree and leave the working tree exactly as it was before returning.",
      ].join("\n")
    : "Experiments are disabled by settings (agents.allowExperiments = false). Do not create worktrees or run experiments; fail closed to cant-tell.";

  return [
    "Run /empirical-research on the following ask. Do not edit .pi/principles.md or .pi/goals.json.",
    "",
    `Ask: ${ask}`,
    "",
    `Loaded principles (${principlesResult.path}):`,
    `- ${principleIds}`,
    "",
    `Loaded goals (${goalsResult.path}):`,
    `- ${goalIds}`,
    "",
    "Steps:",
    "1. Restate the ask in one sentence and name what would count as falsifying evidence.",
    "2. Check the ask against every principle and goal by id: mark each as supports, conflicts, or not-relevant with a brief reason.",
    `3. Experiment: ${experimentPolicy}`,
    "4. Compute the verdict using packages/agents/verdict.mjs computeVerdict() from the recorded checks, measurements, and gate outcome (proceed, dont-proceed, or cant-tell). Never substitute a prose guess for the code verdict.",
  ].join("\n");
}
