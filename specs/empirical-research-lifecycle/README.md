# EmpiricalResearchLifecycle TLA+ spec

Models `packages/agents/research-lifecycle.mjs` (`step(state, event)`) for
`/empirical-research`.

- `EmpiricalResearchLifecycle.cfg` checks safety (`NoLeakedWorktree`,
  `NoWorktreeWhenDisallowed`, `CleaningHasWorktree`, `NoResurrection`) and
  liveness (`WorktreeEventuallyCleaned`, `Terminates`).
- `EmpiricalResearchLifecycleSeededBug.cfg` is a negative check (`SeededBug = TRUE`)
  confirming TLC catches a leaked worktree on interrupt (exit 12).

Run with `npm run tlc`. Java and `tla2tools.jar` are dev and CI only.
