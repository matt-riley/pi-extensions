// The judgement applies to one user turn. In particular, selecting a prototype
// usually starts implementation and should not immediately reopen the gallery.
export const presentationQuestion = {
  type: "noul",
  instructions:
    "Does the current user prompt call for an interactive browser presentation? Judge the deliverable of this turn. Use conversation only to resolve what the prompt refers to. Respect explicit requests for a pane or plain text.",
  criteria: {
    true: "The user wants to see or choose visual prototypes, explicitly wants an interactive answer, or would materially benefit from comparing measurements or seeing architectural relationships.",
    false:
      "The user wants a test, patch, implementation of an already selected option, a short factual answer, or plain text. The words website, architecture or research alone do not call for a pane.",
  },
};

export function presentationGuidance(answer) {
  const p = answer?.noul;
  if (answer?.type !== "noul" || !Number.isFinite(p) || p < 0 || p > 1) return null;
  if (p >= 0.8)
    return "Presentation recommendation for this turn: use present_response to show the deliverable when ready. Honour the user's explicit format and scope.";
  if (p <= 0.2)
    return "Presentation recommendation for this turn: complete the requested work and reply in the conversation. Honour an explicit request for a preview.";
  return null;
}
