// emphasis.mjs — display-only emphasis for assistant replies in pi's terminal.
//
//   [[Blocked]]      a rounded status pill colored by its word, with that word's icon
//   ## Finding       a heading or leading bold label takes an icon from its word
//   **anchor term**  bold keeps its weight and takes a theme color
//   ✓ ✗ → ├──        success, error, accent and dim colors
//
// Adapted from pi-emphasis by John Lindquist (MIT, github.com/johnlindquist/pi-emphasis).
// The changes: options are passed in rather than read from the environment, the
// escape handling avoids control-character regexes, and the vocabulary carries the
// evidence words this collection's AGENTS.md asks for (attempted, unknown, and where
// a check ran).
//
// Plain .mjs so node --test covers it; index.ts only wires it to pi.

const ESC = "\u001b";
const sgr = (code) => `${ESC}[${code}m`;

/**
 * Each tone's words. `core` are the words the agent is told to write; `also` are
 * accepted and colored the same. Lowercase or not, matching ignores case.
 */
export const VOCABULARY = {
  error: {
    core: ["Failed", "Blocked", "Broken", "Unsafe"],
    also: ["fail", "failing", "error", "rejected", "down"],
  },
  warning: {
    core: [
      "Needs you",
      "Decision",
      "Unverified",
      "Attempted",
      "Partial",
      "Skipped",
      "In progress",
      "Pending",
      "At risk",
    ],
    also: ["needs review", "waiting", "review", "todo", "stale", "draft", "unknown"],
  },
  success: {
    core: ["Done", "Passed", "Observed", "Fixed", "Live", "Recommended", "Keep"],
    also: [
      "pass",
      "ready",
      "merged",
      "safe",
      "verified",
      "shipped",
      "ok",
      "approved",
      "complete",
      "completed",
      "finished",
      "healthy",
    ],
  },
  danger: { core: ["Costs money", "Destructive", "Irreversible"], also: [] },
  mode: { core: ["Brainstorm", "Investigate", "Preview", "Implement", "Qualify"], also: [] },
  owner: { core: ["Owned", "Shared", "Foreign"], also: [] },
};

/** Soft blue like any unknown label, but with an icon and a place in the guidance. */
export const CONTEXT_WORDS = ["Inferred", "New", "Changed", "Optional"];

/** Tones in the order a word is matched; a word sits in exactly one, so order only documents intent. */
const TONES = ["danger", "error", "warning", "success", "mode", "owner"];

const TONE_WORDS = Object.fromEntries(
  TONES.map((tone) => [
    tone,
    [...VOCABULARY[tone].core, ...VOCABULARY[tone].also].map((w) => w.toLowerCase()),
  ]),
);

// Font Awesome glyphs from the Nerd Font set: one cell wide in every terminal.
const CHECK = "";
const CROSS = "";
const CLOCK = "";
const QUESTION = "";

/** The icon each known pill word carries. Words without an entry stay text-only. */
const PILL_ICONS = {
  done: CHECK,
  passed: CHECK,
  pass: CHECK,
  complete: CHECK,
  completed: CHECK,
  ok: CHECK,
  verified: CHECK,
  ready: CHECK,
  observed: "",
  recommended: "",
  fixed: "",
  live: "",
  shipped: "",
  approved: "",
  merged: "",
  healthy: "",
  keep: "",
  safe: "",
  failed: CROSS,
  fail: CROSS,
  failing: CROSS,
  error: CROSS,
  rejected: CROSS,
  blocked: "",
  broken: "",
  unsafe: "",
  down: "",
  "needs you": "",
  decision: "",
  unverified: QUESTION,
  unknown: QUESTION,
  attempted: "",
  "at risk": "",
  "in progress": "",
  pending: CLOCK,
  waiting: CLOCK,
  partial: "",
  skipped: "",
  review: "",
  stale: "",
  draft: "",
  todo: "",
  inferred: "",
  new: "",
  changed: "",
  optional: "",
  "costs money": "",
  destructive: "",
  irreversible: "",
  brainstorm: "",
  investigate: "",
  preview: "",
  implement: "",
  qualify: "",
  owned: "",
  shared: "",
  foreign: "",
};

/** Words displayed as one canonical word, so the same state always reads the same. */
const SYNONYMS = {
  complete: "Done",
  completed: "Done",
  ok: "Done",
  finished: "Done",
  pass: "Passed",
  fail: "Failed",
  failing: "Failed",
  error: "Failed",
  waiting: "Pending",
  "needs review": "Review",
  unknown: "Unverified",
};

/** The icon a heading or a line's leading bold label takes from its word. */
const LABEL_ICONS = {
  finding: "",
  result: "",
  status: "",
  evidence: "",
  cause: "",
  effect: "",
  fix: "",
  risk: "",
  limits: "",
  cost: "",
  decision: "",
  options: "",
  plan: "",
  next: "",
  why: "",
  how: "",
  rule: "",
  example: "",
  checked: CHECK,
  verdict: "",
  rollback: "",
  undo: "",
  review: "",
  scoreboard: "",
  terminal: "",
  folder: "",
  file: "",
  branch: "",
  ideas: "",
};

/** Lead-in words that name the action a pill calls for. With a colon they take an icon anywhere. */
const ACTION_ICONS = {
  check: "",
  do: "",
  next: "",
  unblock: "",
  left: "",
  run: "",
  guard: "",
  undo: "",
  see: "",
};
const ACTION_LABEL = new RegExp(`(\\*\\*)(${Object.keys(ACTION_ICONS).join("|")})(:\\*\\*)`, "gi");

// A label may open with its own Private Use Area glyph, which wins over the table's icon.
const OWN_ICON = /^\s*([-]|[\u{f0000}-\u{ffffd}])\s*/u;

/** Every known word, longest first so "needs review" wins over "needs". */
const KNOWN = [
  ...new Set([
    ...Object.values(TONE_WORDS).flat(),
    ...Object.keys(PILL_ICONS),
    ...Object.keys(SYNONYMS),
  ]),
].sort((a, b) => b.length - a.length);

/** A pill label read as icon, display word and lookup key; a known word may carry detail. */
function splitLabel(label) {
  const own = label.match(OWN_ICON);
  const text = (own ? label.slice(own[0].length) : label).replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();
  const known = KNOWN.find(
    (k) => lower === k || (lower.startsWith(k) && /[ :]/.test(lower[k.length])),
  );
  const canonical = known ? SYNONYMS[known] : undefined;
  const key = (canonical ?? known ?? lower).toLowerCase();
  const word = canonical ? canonical + text.slice(known.length) : text;
  return { icon: own?.[1] ?? PILL_ICONS[key], word, key };
}

/** The color group a pill label belongs to; any unknown word is neutral. */
export function toneOf(label) {
  const { key } = splitLabel(label);
  return TONES.find((tone) => TONE_WORDS[tone].includes(key)) ?? "neutral";
}

/** A background escape rewritten as the same color in the foreground, for the pill's end caps. */
function bgToFg(bg) {
  let out = bg.replaceAll(`${ESC}[48;`, `${ESC}[38;`);
  for (let n = 0; n <= 7; n++) {
    out = out.replaceAll(sgr(`4${n}`), sgr(`3${n}`)).replaceAll(sgr(`10${n}`), sgr(`9${n}`));
  }
  return out;
}

/** Solid chips in the terminal's own colors: louder than the panel-colored tones. */
const solid = (code) => ({ label: sgr(code) + sgr(7), cap: sgr(code) });

/**
 * Colors taken from a pi theme. A theme without `getFgAnsi`/`getBgAnsi` still
 * colors bold text and marks, and leaves pills as typed.
 */
export function createPalette(
  theme,
  { boldColor = "mdLink", roundCaps = true, icons = true } = {},
) {
  const fg = (name) => (text) => theme.fg(name, text);
  const palette = {
    bold: fg(boldColor),
    passed: fg("success"),
    failed: fg("error"),
    arrow: fg("accent"),
    tree: fg("dim"),
    warn: fg("warning"),
    roundCaps,
    icons,
  };
  if (typeof theme.getFgAnsi !== "function" || typeof theme.getBgAnsi !== "function") {
    return palette;
  }
  const tone = (labelFg, bg) => {
    const bgAnsi = theme.getBgAnsi(bg);
    // A theme without panel colors (pi's system theme when the terminal reports
    // none) draws pills in reverse video: the tone's color becomes the background.
    if (!bgAnsi || bgAnsi === sgr(49)) {
      const fgAnsi = theme.getFgAnsi(labelFg === "text" ? "accent" : labelFg);
      return { label: fgAnsi + sgr(7), cap: fgAnsi };
    }
    return { label: bgAnsi + theme.getFgAnsi(labelFg), cap: bgToFg(bgAnsi) };
  };
  palette.pills = {
    success: tone("success", "toolSuccessBg"),
    error: tone("error", "toolErrorBg"),
    warning: tone("warning", "searchMatchBg"),
    neutral: tone("text", "selectedBg"),
    danger: solid(31),
    mode: solid(36),
    owner: solid(34),
  };
  return palette;
}

/** Prefix a known label with its icon, unless it already opens with a glyph. */
function withLabelIcon(label, palette) {
  if (!palette.icons || OWN_ICON.test(label)) return label;
  const word = label
    .replace(/[:\s]+$/, "")
    .trim()
    .toLowerCase();
  const icon =
    LABEL_ICONS[word] ?? (label.trimEnd().endsWith(":") ? ACTION_ICONS[word] : undefined);
  return icon ? `${icon} ${label}` : label;
}

/**
 * Success words that claim the work was checked. Over edits no check has
 * covered they are drawn as a question, with the word kept: the reply still
 * says what it says, the pill says what the run can show.
 */
const CHECKED_CLAIMS = new Set(["done", "passed", "verified", "fixed"]);

function pill(label, palette, unchecked = false) {
  const split = splitLabel(label);
  const doubted = unchecked && CHECKED_CLAIMS.has(split.key);
  const style = palette.pills[doubted ? "warning" : toneOf(label)];
  const icon = doubted ? QUESTION : split.icon;
  const word = doubted ? `${split.word} · unchecked` : split.word;
  // No-break spaces keep a two-word pill on one line when pi wraps the paragraph.
  const text = (
    icon && word && palette.icons ? `${icon} ${word}` : word || label.trim()
  ).replaceAll(" ", " ");
  const pad = palette.roundCaps ? "" : " ";
  const capL = palette.roundCaps ? `${style.cap}${sgr(39)}` : "";
  const capR = palette.roundCaps ? `${style.cap}${sgr(39)}` : "";
  return `${capL}${style.label}${sgr(1)}${pad}${text}${pad}${sgr("22;27")}${sgr(39)}${sgr(49)}${capR}`;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^( {0,3}#{1,6}\s+)(.+)$/;
// Escaped bold markers, bold markers, or a [[pill]] of 1-32 characters.
const INLINE = /(\\*)(\*\*|__)|\[\[([^[\]\n]{1,32})\]\]/g;
// A line's leading bold label, after an optional list marker or tree connector.
const LEAD_LABEL = /^(\s*(?:[-*+]|\d+\.)?\s*(?:[├└]──\s*)?\*\*)([^*`\n]{1,32})(\*\*)/;
const MARKS = [
  [/[✓✔]/g, "passed"],
  [/[✗✘]/g, "failed"],
  [/→/g, "arrow"],
  [/[├└]──/g, "tree"],
];

// A line about removing or moving a file names a path that is meant to be gone.
const GONE_ON_PURPOSE = /\b(?:delet|remov|renam|mov|drop)\w*/i;

/** The path an inline code span names, without backticks or a :line suffix. */
const codePath = (span) =>
  span
    .replace(/^`+|`+$/g, "")
    .trim()
    .replace(/(?::\d+)+$/, "");

/** A marker after a code span whose path does not exist under the session's cwd. */
function missingMark(palette) {
  return " " + palette.warn(`${palette.icons ? "\uf127 " : ""}missing`);
}

function decorateLine(line, palette, open, close, marks) {
  const stale = marks.stale?.size && !GONE_ON_PURPOSE.test(line) ? marks.stale : null;
  const labelled = line.replace(
    LEAD_LABEL,
    (_, before, label, after) => before + withLabelIcon(label, palette) + after,
  );
  // Odd parts are inline code spans, which stay untouched.
  const parts = labelled.split(/(`+[^`]*?`+)/g);
  let result = "";
  let inBold;
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      // pi's code color ends with a foreground reset; restore the bold color after it.
      const mark = stale?.has(codePath(parts[i])) ? missingMark(palette) : "";
      result += parts[i] + mark + (inBold ? open : "");
      continue;
    }
    let prose = parts[i];
    if (palette.icons) {
      prose = prose.replace(
        ACTION_LABEL,
        (_, before, word, after) => `${before}${ACTION_ICONS[word.toLowerCase()]} ${word}${after}`,
      );
    }
    for (const [pattern, key] of MARKS) {
      prose = prose.replace(pattern, (m) => palette[key](m) + (inBold ? open : ""));
    }
    result += prose.replace(INLINE, (match, slashes, marker, label) => {
      if (label !== undefined) {
        if (!palette.pills || !label.trim()) return match;
        return pill(label, palette, marks.unchecked) + (inBold ? sgr(1) + open : "");
      }
      if (slashes.length % 2 === 1) return match; // escaped marker
      if (!inBold) {
        inBold = marker;
        return slashes + marker + open;
      }
      if (inBold === marker) {
        inBold = undefined;
        return slashes + close + marker;
      }
      return match;
    });
  }
  // An unclosed span (streaming, or literal asterisks) ends its color at the line end.
  return inBold ? result + close : result;
}

const PILL = /\[\[([^[\]\n]{1,32})\]\]/g;

/**
 * A heading's icon comes from its words, not its pills, so `## Scope [[Observed]]`
 * is iconed as Scope. Pills outside inline code are drawn as in prose.
 */
function decorateHeading(title, palette, marks) {
  const words = title.replace(PILL, "").trim();
  const iconned = withLabelIcon(words, palette);
  const icon = iconned.slice(0, iconned.length - words.length);
  if (!palette.pills) return icon + title;
  const parts = title.split(/(`+[^`]*?`+)/g);
  return (
    icon +
    parts
      .map((part, i) =>
        i % 2
          ? part
          : part.replace(PILL, (match, label) =>
              label.trim() ? pill(label, palette, marks.unchecked) : match,
            ),
      )
      .join("")
  );
}

/**
 * Apply colors to assistant Markdown, leaving fenced code and inline code alone.
 * `marks.unchecked` draws checked-claim pills as questions; `marks.stale` is a
 * set of paths to mark as missing where an inline code span names one.
 */
export function decorate(markdown, palette, marks = {}) {
  const [open, close] = palette.bold("\u0000").split("\u0000");
  const out = [];
  let fence;
  for (const line of markdown.split("\n")) {
    const fenceMatch = line.match(FENCE);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) {
        fence = undefined;
      }
      out.push(line);
    } else if (fenceMatch) {
      fence = fenceMatch[1];
      out.push(line);
    } else if (HEADING.test(line)) {
      // pi already colors headings; they take an icon and their pills.
      out.push(
        line.replace(
          HEADING,
          (_, hashes, title) => hashes + decorateHeading(title, palette, marks),
        ),
      );
    } else {
      out.push(decorateLine(line, palette, open, close, marks));
    }
  }
  return out.join("\n");
}

const pills = (words) => words.map((w) => `[[${w}]]`).join(", ");
const titled = (words) => words.map((w) => w[0].toUpperCase() + w.slice(1)).join(", ");
const actionLabels = (words) =>
  words.map((w) => `**${w[0].toUpperCase() + w.slice(1)}:**`).join(", ");

/** The reply-style rules given to the model; every word list is read from the tables above. */
export function replyGuidance() {
  const v = VOCABULARY;
  return [
    "Terminal style (colors `[[Word]]` pills, ✓ ✗ → ├── └──, and adds icons to plain labels; never type glyphs):",
    `- **Format:** Open with a bold label; use \`##\` headings, indented \`├──\`/\`└──\` trees, 1–3 bold terms/paragraph, inline code for paths/commands/identifiers, no pills/trees in fences. Iconed labels: ${titled(Object.keys(LABEL_ICONS))}.`,
    "- **Pills are required, not optional.** Use `[[Word]]` (optional detail: [[Passed 12/12]]) from this list only:",
    `  - Red (error): ${pills(v.error.core)}`,
    `  - Yellow (ask/unchecked): ${pills(v.warning.core)}`,
    `  - Green (settled): ${pills(v.success.core)}`,
    `  - Solid red (before acting): ${pills(v.danger.core)}`,
    `  - Cyan (open substantive replies): ${pills(v.mode.core)}`,
    `  - Blue (edits outside task files): ${pills(v.owner.core)}`,
    `  - Context: ${pills(CONTEXT_WORDS)}`,
    "- **Rules:** State check location ([[Passed locally]] vs [[Passed on CI]]; a local pass never stands for a CI pass.). Run checks before [[Unverified]]. One pill/bullet (except `→` chains and scoreboards); repeat [[Needs you]]/[[Decision]] at the end of long replies; none in headings.",
    `- **Actions:** Follow red, yellow, solid-red, and [[Inferred]] pills with: ${actionLabels(Object.keys(ACTION_ICONS))}.`,
    "- **Clean copy:** Keep pills out of paths, commands, code, literal output, files, commit messages, pull request text and machine-readable data; omit pills/trees when plain text is requested.",
  ].join("\n");
}
