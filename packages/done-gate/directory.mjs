// directory.mjs — which directory a check ran in, and what a pass there can cover.
//
// `cd ../other && npm test` says nothing about this repository, and `cd packages/a &&
// npm run check` says nothing about packages/b. So a `cd` is followed only into this
// repository, and the pass is limited to what is under that directory.

import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { isVerifyCommand, splitDirectory } from "../../shared/check-command.mjs";
import { coverageForRun, isTestCommand } from "./coverage.mjs";

/** The directory's path under `cwd`: "" for cwd itself, null when a pass there proves nothing here. */
function scopeOf(directory, cwd) {
  try {
    const root = realpathSync(cwd);
    // It has to exist: after a failed `cd`, `;` would run the check in the wrong place.
    const target = realpathSync(resolve(cwd, directory.replace(/^~(?=\/|$)/, homedir())));
    if (!statSync(target).isDirectory()) return null;
    const scope = relative(root, target);
    if (scope === ".." || scope.startsWith(`..${sep}`) || resolve(root, scope) !== target)
      return null;
    // A nested repository or submodule is not part of the tree the gate fingerprints.
    for (let at = target; at !== root; at = dirname(at))
      if (existsSync(join(at, ".git"))) return null;
    return scope.split(sep).join("/");
  } catch {
    return null;
  }
}

/**
 * A command as the gate judges it: without its `cd`, and with the directory it ran in.
 * Null when it is not a check, or not one of this repository.
 */
export function locateCheck(command, cwd) {
  const { directory, command: rest } = splitDirectory(command);
  if (!isVerifyCommand(rest)) return null;
  if (directory === null) return { command: rest, scope: "" };
  const scope = scopeOf(directory, cwd);
  return scope === null ? null : { command: rest, scope };
}

/**
 * What a passing check in `scope` reached: undefined for everything (a whole-repository
 * gate), else the answer of `coverageForRun`. Paths in and out are relative to the root.
 */
export async function coverageInScope({ command, scope, log, edited, cwd, read, listTests }) {
  const paths = [...edited];
  if (!isTestCommand(command)) {
    if (!scope) return undefined;
    const covered = new Set(paths.filter((path) => path.startsWith(`${scope}/`)));
    return covered.size === paths.length ? "yes" : { covered, why: "scope" };
  }
  const inside = (path) => (scope ? posix.relative(scope, path) : path);
  const result = await coverageForRun({
    command,
    log,
    edited: paths.map(inside),
    cwd: join(cwd, scope),
    read: (path) => read(posix.join(scope, path)),
    listTests: async () =>
      (await listTests())?.filter((path) => !scope || path.startsWith(`${scope}/`)).map(inside) ??
      null,
  });
  if (!result?.covered) return result;
  return { ...result, covered: new Set(paths.filter((path) => result.covered.has(inside(path)))) };
}
