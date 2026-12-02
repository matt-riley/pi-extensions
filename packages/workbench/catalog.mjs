import path from "node:path";

// Built-in and collection commands. Commands are prepared in the editor, not
// sent to the model: sendUserMessage does not dispatch built-ins.
// Tuple shape: [id, group, label, description, aliases, command, readOnly]
const RETURN_INTENT = "where did I leave off";
const ACTIONS = [
  [
    "files",
    "Context",
    "Find a file",
    "Insert a file reference without reading its contents",
    "file reference",
  ],
  [
    "changes",
    "Changes",
    "Inspect changes",
    "Browse staged, unstaged and untracked files",
    "git diff review",
  ],
  [
    "resume",
    "Sessions",
    "Reopen a conversation",
    "Return to a previous conversation",
    `history ${RETURN_INTENT}`,
    "/resume",
  ],
  [
    "tree",
    "Sessions",
    "Conversation tree",
    "Jump between branches and labelled milestones",
    "bookmarks marks",
    "/tree",
  ],
  [
    "name",
    "Sessions",
    "Name this session",
    "Give this conversation a recognizable name",
    "",
    "/name",
  ],
  [
    "fork",
    "Sessions",
    "Fork this session",
    "Explore an alternative in a separate conversation",
    "branch",
    "/fork",
  ],
  [
    "catchup",
    "Session",
    "Catch me up in this session",
    "Summarize changes and pending decisions",
    RETURN_INTENT,
    "/catchup",
  ],
  [
    "handoff-resume",
    "Session",
    "Resume from a saved handoff",
    "Read the saved task and identify the next action",
    RETURN_INTENT,
    "/handoff resume",
  ],
  [
    "diff-turn",
    "Changes",
    "Inspect what changed",
    "Preview the diff since the latest checkpoint",
    "undo last turn",
    "/diff-turn",
    true,
  ],
  [
    "undo",
    "Changes",
    "Restore checkpoint",
    "Restore the working tree to a checkpoint",
    "undo last turn",
    "/undo",
  ],
  ["new", "Sessions", "New session", "Start a fresh conversation", "", "/new"],
  [
    "safe-compact",
    "Sessions",
    "Safe compact",
    "Compact now with a verified handoff",
    "compact compress context handoff",
    "/safe-compact",
  ],
  [
    "safe-compact-plan",
    "Sessions",
    "Preview safe compact",
    "Dry run: show the handoff that would replace session history",
    "compact dry run preview handoff",
    "/safe-compact-plan",
    true,
  ],
  [
    "safe-compact-info",
    "Sessions",
    "Safe compact info",
    "Show safe-compact thresholds and current context usage",
    "compact thresholds context budget",
    "/safe-compact-info",
    true,
  ],
  ["exit", "Sessions", "Exit pi", "Close this pi session", "quit leave bye close", "/exit"],
  ["plan", "Work", "Plan", "Open the existing read-only planning controls", "", "/plan"],
  [
    "subagents",
    "Work",
    "Subagents",
    "Open existing child-agent controls; never enable automatically",
    "",
    "/subagents",
  ],
  [
    "improve",
    "Work",
    "Improve prompt",
    "Rewrite the current draft or last prompt with a hosted model",
    "coach rewrite refine polish",
    "/improve",
  ],
  [
    "doctor",
    "Diagnostics",
    "Health check",
    "Read-only health report: versions, tools, router and agent files",
    "doctor diagnose status health check",
    "/doctor",
    true,
  ],
  [
    "usage",
    "Diagnostics",
    "Usage report",
    "Show active-branch tokens, cache usage, costs and tool failures",
    "usage tokens cost spend stats",
    "/usage",
    true,
  ],
  [
    "model",
    "Interface",
    "Choose a model",
    "Select the model for this session",
    "provider",
    "/model",
  ],
  ["settings", "Interface", "Settings", "Open pi's settings", "preferences", "/settings"],
  [
    "hotkeys",
    "Interface",
    "Keyboard help",
    "Show active shortcuts",
    "keymaps bindings help",
    "/hotkeys",
    true,
  ],
  [
    "session",
    "Interface",
    "Session details",
    "Show tokens, cost and session information",
    "usage accounting",
    "/session",
    true,
  ],
  [
    "footer",
    "Interface",
    "Toggle footer",
    "Switch between the personal and built-in statusline",
    "statusline",
    "/footer",
  ],
];

const LOADED_ONLY = new Set([
  "diff-turn",
  "undo",
  "plan",
  "subagents",
  "improve",
  "doctor",
  "usage",
  "safe-compact",
  "safe-compact-plan",
  "safe-compact-info",
  "footer",
  "exit",
]);

const WORKFLOW_STAGES = [
  ["Plan", ["restate", "design", "workflow", "arena", "swarm", "upgrade", "migrate", "triage"]],
  ["Explore", ["tldr", "explain", "why", "blast", "debug"]],
  ["Verify", ["test", "verify-setup"]],
  ["Review", ["review", "interrogate", "pr", "simplify", "refactor", "trail"]],
  ["Ship", ["commit", "open-pr", "ship", "babysit"]],
  ["Session", ["catchup", "handoff", "recall", "mine", "retro", "cost", "garden"]],
];

const PROMPT_STAGE = new Map();
const STAGE_ORDER = new Map();
for (const [stageIndex, [stage, names]] of WORKFLOW_STAGES.entries()) {
  STAGE_ORDER.set(stage, stageIndex);
  for (const name of names) PROMPT_STAGE.set(name, stage);
}

export function commandCatalog(commands = []) {
  const loaded = new Set(commands.map((command) => command.name));
  const items = ACTIONS.filter(([id]) => {
    if (id === "catchup" || id === "handoff-resume") {
      const name = id === "catchup" ? id : "handoff";
      return commands.some((c) => c.name === name && c.source === "prompt");
    }
    return !LOADED_ONLY.has(id) || loaded.has(id);
  }).map(([id, group, label, description, aliases, command, readOnly = false]) => ({
    id,
    group,
    label,
    description,
    aliases,
    command,
    readOnly,
  }));
  const known = new Set(items.map((item) => item.command));
  const prompts = [];
  const other = [];
  for (const command of commands) {
    const text = "/" + command.name;
    if (
      command.name === "ui" ||
      command.name === "files" ||
      command.name === "changes" ||
      known.has(text)
    )
      continue;
    known.add(text);
    const stage = command.source === "prompt" ? PROMPT_STAGE.get(command.name) : undefined;
    const isPrompt = command.source === "prompt";
    const entry = {
      id: text,
      group: stage ?? (isPrompt ? "Prompts" : "Commands"),
      label: text,
      description: command.description ?? command.source ?? "",
      aliases: "",
      command: text,
      readOnly: false,
    };
    if (isPrompt) prompts.push(entry);
    else other.push(entry);
  }
  prompts.sort(
    (a, b) =>
      (STAGE_ORDER.get(a.group) ?? WORKFLOW_STAGES.length) -
      (STAGE_ORDER.get(b.group) ?? WORKFLOW_STAGES.length),
  );
  return [...items, ...prompts, ...other];
}

export function searchItems(items, query = "") {
  const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  const direct = (item) => {
    const primary = [item.label, item.command ?? ""].join(" ").toLocaleLowerCase();
    return words.every((word) => primary.includes(word));
  };
  return items
    .filter((item) => {
      const text = [item.label, item.description, item.group, item.aliases, item.command ?? ""]
        .join(" ")
        .toLocaleLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort((a, b) => Number(direct(b)) - Number(direct(a)));
}

/** A reference is inert prompt text, not @file (which pi expands on submit). */
export function referenceText(root, file, cwd) {
  return JSON.stringify(path.relative(cwd, path.resolve(root, file)) || ".");
}
