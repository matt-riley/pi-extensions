// research-prompt.mjs — build the concise /empirical-research task prompt.

/**
 * Build the user message dispatched by /empirical-research <ask>.
 * Points at .pi/principles.md and .pi/goals.json rather than duplicating prose.
 */
export function buildEmpiricalResearchPrompt({
  ask,
  principlesResult,
  goalsResult,
  settings,
  worktree = null,
}) {
  const principleIds = principlesResult.principles
    .map((p) => `${p.id}${p.hardInvariant ? " [hard invariant]" : ""}: ${p.text}`)
    .join("\n- ");
  const goalIds = goalsResult.goals
    .map((g) => {
      const op = g.measure.direction === "lower" ? "<=" : ">=";
      return `${g.id} (priority ${g.priority}, ${g.subsystem}): ${g.goal} [bar ${op} ${g.measure.bar} ${g.measure.unit}; measure: ${g.measure.command}; verify: ${g.verification}]`;
    })
    .join("\n- ");

  const experimentPolicy = settings.allowExperiments
    ? [
        worktree
          ? `A throwaway worktree has been created for you at: ${worktree}. Keep any prototype edits strictly inside that worktree; do not modify the main working tree.`
          : "No git worktree was created for this directory; keep the working tree clean and run read-only measurements or tests.",
        `Run the cheapest experiment that could falsify the ask. Pass affected goal ids in experiment.measureGoals so the extension runs ${settings.sampleRuns} uncached samples (completed > 0, cached: 0) and their verification gates (timeout ${settings.commandTimeoutMs}ms).`,
        "Background-job evidence counts only when the job completed untouched on the current revision.",
      ].join("\n")
    : "Experiments are disabled by settings (agents.allowExperiments = false). Do not create worktrees or run experiments.";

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
    "4. Call the empirical_research_record tool with principleChecks, goalChecks, and experiment results. The extension computes the final verdict (proceed, dont-proceed, or cant-tell) in code and cleans up the throwaway worktree.",
  ].join("\n");
}
