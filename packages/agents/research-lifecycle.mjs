// research-lifecycle.mjs — pure state machine for /empirical-research.
//
//   step(state, event) -> { state, effects }
//
// Guarantees that any throwaway worktree created during an experiment is always
// cleaned up before reaching a terminal phase, even on interruption or error.

export const TERMINAL_PHASES = new Set(["done", "interrupted", "failed"]);

function noChange(state, effects = []) {
  return { state, effects };
}

function transitionToCleanupOrTerminal(state, outcome, reason, extraEffects = []) {
  if (state.worktree) {
    return {
      state: {
        ...state,
        phase: "cleaning",
        pendingOutcome: outcome,
        reason: reason ?? state.reason ?? null,
      },
      effects: [...extraEffects, { type: "cleanup_worktree", worktree: state.worktree }],
    };
  }
  return {
    state: {
      ...state,
      phase: outcome,
      pendingOutcome: null,
      worktree: null,
      reason: reason ?? state.reason ?? null,
    },
    effects: [...extraEffects, { type: "finish", phase: outcome, verdict: state.verdict }],
  };
}

/** Pure transition function for an /empirical-research run. */
export function step(state, event) {
  if (!event || typeof event.type !== "string") {
    return noChange(state);
  }

  if (state && TERMINAL_PHASES.has(state.phase)) {
    return noChange(state);
  }

  if (event.type === "start") {
    if (state) {
      return noChange(state, [
        { type: "notify", level: "error", text: "empirical-research: a run is already active" },
      ]);
    }
    const allowExperiments = event.allowExperiments !== false;
    return {
      state: {
        phase: "loading",
        ask: String(event.ask ?? "").trim(),
        allowExperiments,
        worktree: null,
        pendingOutcome: null,
        verdict: null,
        reason: null,
      },
      effects: [{ type: "load_files" }],
    };
  }

  if (!state) {
    return noChange(state);
  }

  if (event.type === "interrupt") {
    if (state.phase === "cleaning") return noChange(state);
    return transitionToCleanupOrTerminal(state, "interrupted", event.reason ?? "interrupted");
  }

  if (event.type === "error") {
    if (state.phase === "cleaning") return noChange(state);
    return transitionToCleanupOrTerminal(state, "failed", event.reason ?? "error");
  }

  switch (state.phase) {
    case "loading": {
      if (event.type !== "files_loaded") return noChange(state);
      if (!event.ok) {
        return {
          state: {
            ...state,
            phase: "done",
            verdict: "cant-tell",
            reason: event.reason ?? "files missing or invalid",
            worktree: null,
            pendingOutcome: null,
          },
          effects: [{ type: "finish", phase: "done", verdict: "cant-tell" }],
        };
      }
      if (!state.allowExperiments) {
        return {
          state: { ...state, phase: "checking", worktree: null },
          effects: [{ type: "await_checks" }],
        };
      }
      return {
        state: { ...state, phase: "experimenting" },
        effects: [{ type: "run_experiment" }],
      };
    }

    case "experimenting": {
      if (event.type === "worktree_created") {
        if (!state.allowExperiments || state.worktree || !event.worktree) {
          return noChange(state);
        }
        return {
          state: { ...state, worktree: String(event.worktree) },
          effects: [],
        };
      }
      if (event.type === "checks_recorded") {
        return {
          state: { ...state, phase: "checking" },
          effects: [{ type: "measure_and_verify" }],
        };
      }
      return noChange(state);
    }

    case "checking": {
      if (event.type === "checks_recorded") {
        return {
          state: { ...state, phase: "judging" },
          effects: [{ type: "compute_verdict", ran: false }],
        };
      }
      if (event.type === "experiment_finished") {
        return {
          state: { ...state, phase: "judging" },
          effects: [
            {
              type: "compute_verdict",
              ran: Boolean(event.ran),
              gatePassed: Boolean(event.gatePassed),
            },
          ],
        };
      }
      return noChange(state);
    }

    case "judging": {
      if (event.type !== "verdict_computed") return noChange(state);
      const verdict =
        event.verdict === "proceed" ||
        event.verdict === "dont-proceed" ||
        event.verdict === "cant-tell"
          ? event.verdict
          : "cant-tell";
      const next = { ...state, verdict };
      return transitionToCleanupOrTerminal(next, "done", null, [
        { type: "record_verdict", verdict },
      ]);
    }

    case "cleaning": {
      if (event.type !== "worktree_cleaned") return noChange(state);
      const finalPhase =
        state.pendingOutcome && TERMINAL_PHASES.has(state.pendingOutcome)
          ? state.pendingOutcome
          : "interrupted";
      return {
        state: {
          ...state,
          phase: finalPhase,
          worktree: null,
          pendingOutcome: null,
        },
        effects: [{ type: "finish", phase: finalPhase, verdict: state.verdict }],
      };
    }

    default:
      return noChange(state);
  }
}
