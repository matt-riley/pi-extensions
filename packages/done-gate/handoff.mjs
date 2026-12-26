// handoff.mjs — commands a reply tells the user to run that cannot work as written.
//
// Two kinds, both decided from the text: a `<placeholder>` nobody filled in, and a
// script run from /tmp, which a restart empties. A command only counts when the user is
// told to run it: it is in a shell block, or in inline code straight after "run". Usage
// notes such as `npm run <name>` are ordinary writing and are left alone.

import { stripHeredocs } from "../../shared/shell-parse.mjs";

const BLOCK = /^[ \t]*```(\w*)[^\n]*\n([\s\S]*?)^[ \t]*```/gm;
const SHELL = new Set(["bash", "sh", "zsh", "shell", "console"]);
const INLINE = /`([^`\n]+)`/g;
const TOLD_TO_RUN = /\brun\b[:*\s]*$/i;
// `cat <in >out` is a redirect: a placeholder closes straight after a word character.
const PLACEHOLDER = /(?<=^|[\s=:/@"'])<[A-Za-z](?:[\w .-]*\w)?>/gm;
const TMP_SCRIPT =
  /(?:\b(?:ba|z)?sh\s+(?:-\w+\s+)*|(?:^|[;&|]\s*|\bsudo\s+))((?:\/private)?\/tmp\/[\w./-]+)/gm;
const MAX_NAMED = 3;

/** Commands the reply tells the user to run, in order. */
export function commandsToRun(reply) {
  const text = String(reply ?? "");
  const commands = [];
  const prose = text.replace(BLOCK, (block, language, body) => {
    if (SHELL.has(language.toLowerCase())) commands.push(body);
    return "\n";
  });
  for (const match of prose.matchAll(INLINE)) {
    const [, code] = match;
    // A slash command's `<argument>` is its usage, and one word is a name.
    if (code.startsWith("/") && !/^\/(?:private\/)?tmp\//.test(code)) continue;
    if (TOLD_TO_RUN.test(prose.slice(0, match.index))) commands.push(code);
  }
  return commands;
}

/** What stops those commands from working: { placeholders, scripts }, each without repeats. */
export function brokenCommands(reply) {
  const placeholders = new Set();
  const scripts = new Set();
  for (const command of commandsToRun(reply)) {
    const { text } = stripHeredocs(command);
    // Markup such as `<b>x</b>` closes its tags.
    if (!text.includes("</"))
      for (const [found] of text.matchAll(PLACEHOLDER)) placeholders.add(found);
    for (const match of text.matchAll(TMP_SCRIPT)) {
      const [, path] = match;
      // The same command wrote the script first, so it is there when it runs.
      if (text.indexOf(path) >= match.index) scripts.add(path);
    }
  }
  return { placeholders: [...placeholders], scripts: [...scripts] };
}

const named = (items) =>
  items
    .slice(0, MAX_NAMED)
    .map((item) => `\`${item}\``)
    .join(", ");

/** The reminder for a reply, or null when its commands can be run as written. */
export function handoffReminder(reply) {
  const { placeholders, scripts } = brokenCommands(reply);
  if (placeholders.length === 0 && scripts.length === 0) return null;
  const lines = ["You gave the user a command that will not work as written."];
  if (placeholders.length > 0)
    lines.push(
      `${named(placeholders)} is not filled in. Look the value up and put it in, or have the command find it or prompt for it. If only the user can know it, say what to replace and where to find it.`,
    );
  if (scripts.length > 0)
    lines.push(
      `${named(scripts)} is in /tmp, which is emptied when that machine restarts. Give the commands themselves, or put the script somewhere that lasts and check that it is there.`,
    );
  lines.push("Reply with only the corrected command and what it does.");
  return lines.join("\n");
}
