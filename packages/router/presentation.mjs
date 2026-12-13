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

const PANE =
  "Presentation recommendation for this turn: use present_response to show the deliverable when ready. Honour the user's explicit format and scope.";
const CHAT =
  "Presentation recommendation for this turn: complete the requested work and reply in the conversation. Honour an explicit request for a preview.";

// Match directives, not topics like a preview bug or a plain text parser.
export function localPresentationGuidance(prompt) {
  const text = prompt
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/, "")
    .replace(/^please |,? please$/g, "");
  if (
    /^(?:ok(?:ay)?|yes|yep|sure|thanks|thank you|go ahead|do it|proceed|continue|keep going|carry on)$/.test(
      text,
    )
  )
    return CHAT;
  const chat =
    /(?:^|\b(?:in|as|just) |[,;:.-] )(?:plain[ -]text(?: only)?|text only|no (?:pane|preview))(?:$|[,;:.])/.test(
      text,
    );
  const request = text.replace(/^(?:can|could) you /, "");
  const pane =
    /^(?:show(?: me)?|open|give me) (?:a |an |the )?(?:interactive )?(?:preview|pane)(?:$|[?.!,]| of | for )/.test(
      request,
    ) ||
    /^(?:preview (?:it|this|that|the)\b|use present_response\b|answer this request using the present_response tool\b)/.test(
      request,
    ) ||
    /^(?:show|present|open) .+ in (?:a|the) (?:browser |interactive )?pane$/.test(request);
  if (chat === pane) return null;
  return chat ? CHAT : PANE;
}

export function presentationGuidance(answer) {
  const p = answer?.noul;
  if (answer?.type !== "noul" || !Number.isFinite(p) || p < 0 || p > 1) return null;
  if (p >= 0.8) return PANE;
  if (p <= 0.2) return CHAT;
  return null;
}
