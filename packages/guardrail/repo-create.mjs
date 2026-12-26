// repo-create.mjs — files a new GitHub repository should start with.
//
// `gh repo create --source` publishes a folder as it is. A file every repository
// should have, such as a Renovate config, is easy to forget there and has to be asked
// for afterwards. So the folder is checked first, and the agent is told what to add.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { findHead, splitSegments, stripHeredocs, tokenize } from "../../shared/shell-parse.mjs";

// A path only the shell can work out.
const DYNAMIC = /[$`*?]|^-$/;

const placed = (path, from) =>
  from === null || !path || DYNAMIC.test(path)
    ? null
    : resolve(from, path.replace(/^~(?=\/|$)/, homedir()));

function flagValue(args, long, short) {
  for (const [index, arg] of args.entries()) {
    if (arg === long || arg === short) return args[index + 1] ?? "";
    if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1);
  }
  return null;
}

/** The folders a command would turn into GitHub repositories, where the text says which. */
export function repoCreateSources(command, cwd) {
  if (typeof command !== "string") return [];
  const found = [];
  let at = cwd;
  for (const segment of splitSegments(stripHeredocs(command).text)) {
    let { head, args } = findHead(tokenize(segment));
    if (head === "rtk") ({ head, args } = findHead(args));
    if (head === "cd") at = placed(args[0] ?? "~", at);
    if (head !== "gh" || args[0] !== "repo" || args[1] !== "create") continue;
    // A template brings its own files.
    if (flagValue(args, "--template", "-p") !== null) continue;
    const source = placed(flagValue(args, "--source", "-s"), at);
    if (source) found.push(source);
  }
  return found;
}

/** The first new repository that lacks a required file: null, or { directory, files }. */
export function missingRepoFiles({ command, cwd, required }) {
  if (!required?.length) return null;
  for (const directory of repoCreateSources(command, cwd)) {
    const files = required.filter((file) => !existsSync(join(directory, file)));
    if (files.length) return { directory, files };
  }
  return null;
}
