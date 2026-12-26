// task.mjs — the request `/deslop <target>` sends to the agent.
//
// A directory means its prose files. Comments in code are covered when the user asks:
// with `--comments`, by naming a code file or a pattern that matches some, or in words.

export const COMMENTS_FLAG = "--comments";

const PROSE =
  "Remove filler, sales language, stock contrasts, repetitive punchy sentences and " +
  "unnecessary decoration. Preserve all facts, instructions, caveats, links, code " +
  "and the author's meaning. Keep wording that is already clear; do not invent " +
  "claims or swap one stock phrase for another. ";

const COMMENTS =
  "In a code file, change only its comments and doc comments, never code or strings. " +
  "Delete a comment that only repeats the code beside it. Keep every reason, warning, " +
  "unit and reference. Leave licence headers, lint and compiler directives, build tags, " +
  "commented-out code and generated files as they are, and keep the form the language's " +
  "documentation tools expect. Check that the diff of each code file touches comments only. ";

/** Split `--comments` from the target; the rest is one path, spaces included. */
function parseTarget(args) {
  const words = args.trim().split(/(\s+)/);
  const comments = words[0] === COMMENTS_FLAG || words.at(-1) === COMMENTS_FLAG;
  if (!comments) return { target: args.trim(), comments };
  const rest = words[0] === COMMENTS_FLAG ? words.slice(1) : words.slice(0, -1);
  return { target: rest.join("").trim(), comments };
}

export function rewriteTask(args) {
  const { target, comments } = parseTarget(args);
  const directory = comments
    ? "If it is a directory, recursively find its prose files (.md, .mdx, .markdown, .txt, .rst, .adoc) " +
      "and its code files, and deslop them in place. For directory input, change only files within that directory; "
    : "If it is a directory, recursively find its prose files " +
      "(.md, .mdx, .markdown, .txt, .rst, .adoc) and deslop them in place. " +
      "For directory input, change only prose files within that directory; ";
  return (
    `Inspect the path ${JSON.stringify(target)} relative to the current working directory. ` +
    "Check for a literal path first. If it does not exist and the input contains glob syntax, " +
    "expand it and deslop every prose or code file it matches, without asking. " +
    "If it is a description rather than a path, deslop the files it describes. " +
    "If it is a file, read it and deslop its existing prose in place. " +
    directory +
    "do not follow symlinks outside it. For a directory, pattern or description, skip " +
    "dependency, generated and version-control directories. " +
    PROSE +
    COMMENTS +
    "Read each complete file before editing, " +
    "change only the selected files (only that file for a file input), and review the diff " +
    "for meaning changes. If the path is missing or unreadable, report that without creating it. " +
    `If a directory contains no ${comments ? "prose or code" : "prose"} files, report that without creating any.`
  );
}
