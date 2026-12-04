// jev-moment.mjs — Jev's "is now a clean boundary?" judgement, shared by
// safe-compact (when to compact) and quality's breakpoint tidy-up suggestion
// (when to suggest a tidy-up). One question set, so both features' answers land
// in the jev-decision ledger under the same ids and can be compared.
// `ask` is injectable so callers test without a network.

import { askSystemOne, noulValue, scoreValue } from "./systemone.mjs";
import { excerpt } from "./spans.mjs";

const noul = (instructions, whenTrue, whenFalse) => ({
  type: "noul",
  instructions,
  criteria: { true: whenTrue, false: whenFalse },
});

/**
 * The moment check: is now a clean place to compact? Two routes to "yes": a unit
 * of work just finished, or the task switched and the next step needs little of
 * the earlier work (the best time to compact, since old history matters least).
 */
export async function judgeMoment({
  recentText,
  currentRequest = "",
  previousWork = "",
  ask = askSystemOne,
  signal,
}) {
  const compare = Boolean(currentRequest.trim() && previousWork.trim());
  const { answers } = await ask({
    state: {
      recent_activity: excerpt(recentText, 3000),
      ...(compare && {
        current_request: excerpt(currentRequest, 600),
        previous_work: excerpt(previousWork, 1500),
      }),
    },
    questions: {
      mid_flight: noul(
        "In `recent_activity`, is the agent partway through a multi-step change where the next step depends " +
          "on output or file contents it has just read?",
        "It is mid-change and would lose its place if the context were reduced now.",
        "Nothing in progress depends on fresh, unrecorded detail.",
      ),
      completed: noul(
        "In `recent_activity`, was a subtask or unit of work just finished and reported?",
        "A piece of work just completed.",
        "Work is still ongoing or nothing has concluded.",
      ),
      debugging: noul(
        "In `recent_activity`, is the agent actively diagnosing an error or failing test that is not yet fixed?",
        "An unresolved failure is being investigated.",
        "No active debugging.",
      ),
      ...(compare && {
        switched_gears: noul(
          "Is `current_request` a different task from `previous_work`?",
          "A new feature, a different file area, a different goal, or an unrelated question.",
          "The same task continuing, a follow-up, or a fix to what was just done.",
        ),
        needs_history: {
          type: "score",
          instructions: "How much of `previous_work` does the next step of `current_request` need?",
          criteria: [
            "None: the new work stands alone.",
            "Some: a file name, a decision, or a reference.",
            "Most of it: the work continues directly from it.",
          ],
        },
      }),
    },
    signal,
  });
  const midFlight = noulValue(answers?.mid_flight);
  const completed = noulValue(answers?.completed);
  const debugging = noulValue(answers?.debugging);
  const switched = noulValue(answers?.switched_gears);
  const needsHistory = scoreValue(answers?.needs_history);
  // Unknown counts against compacting: waiting one more turn is cheap.
  const settled = midFlight !== null && debugging !== null;
  const finished = (completed ?? 0) >= 0.5 || (settled && midFlight < 0.4 && debugging < 0.4);
  const switchedAway =
    compare &&
    (switched ?? 0) >= 0.7 &&
    needsHistory !== null &&
    needsHistory < 1 &&
    settled &&
    midFlight < 0.6 &&
    debugging < 0.4;
  const clean = settled && (finished || switchedAway);
  return { clean, midFlight, completed, debugging, switched, needsHistory };
}
