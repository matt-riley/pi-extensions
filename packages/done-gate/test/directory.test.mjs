// A check after `cd` counts for this repository only, and for no more than that directory.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isVerifyCommand, splitDirectory } from "../../../shared/check-command.mjs";
import { coverageInScope, locateCheck } from "../directory.mjs";

function repo(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "done-gate-cd-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, "repo");
  for (const path of [".git", "packages/a", "my app", "vendor/lib/.git"])
    mkdirSync(join(cwd, path), { recursive: true });
  mkdirSync(join(base, "other"));
  symlinkSync(join(base, "other"), join(cwd, "link"));
  return { base, cwd };
}

test("a check after cd is placed in the directory it ran in", (t) => {
  const { cwd } = repo(t);
  for (const [command, scope] of [
    ["npm test", ""],
    [`cd ${cwd} && npm test`, ""],
    [`cd '${cwd}'\nnpm test`, ""],
    ["cd packages/a && npm test", "packages/a"],
    ["cd packages/a; npm test", "packages/a"],
    ["cd packages/../packages/a/ && npm test", "packages/a"],
    ['cd "my app" && npm test', "my app"],
    ["export A=1; cd packages/a && npm test", "packages/a"],
  ])
    assert.deepEqual(locateCheck(command, cwd), { command: "npm test", scope }, command);
  assert.deepEqual(
    locateCheck("set -eo pipefail; cd packages/a; npm test 2>&1 | tail -5; npm run lint", cwd),
    { command: "set -eo pipefail; npm test 2>&1 | tail -5; npm run lint", scope: "packages/a" },
  );
});

test("a check in another repository, or a place that cannot be known, does not count", (t) => {
  const { base, cwd } = repo(t);
  for (const command of [
    "cd ../other && npm test",
    `cd ${base} && npm test`,
    "cd link && npm test", // A symlink out of the repository.
    "cd vendor/lib && npm test", // A repository of its own.
    "cd missing; npm test", // cd fails, and npm test then runs here.
    "cd ~ && npm test",
    "cd - && npm test",
    'cd "$DIR" && npm test',
    "cd packages/* && npm test",
    "cd packages && cd a && npm test",
    "cd packages/a || npm test",
    "cd packages/a && npm test || true",
    "cd packages/a; npm test | tail -5",
    "cd packages/a && npm test && cd ../..",
    "(cd packages/a && npm test)",
    "cd packages/a && ls",
  ])
    assert.equal(locateCheck(command, cwd), null, command);
  assert.equal(isVerifyCommand("cd packages/a && npm test"), false, "without a cwd it is refused");
  assert.equal(splitDirectory('cd "$HOME/x" && npm test').directory, "~/x");
  assert.equal(splitDirectory("cd '~/x' && npm test").directory, "./~/x");
  assert.deepEqual(locateCheck("cd ~ && npm test", homedir()), { command: "npm test", scope: "" });
});

test("a pass in a directory covers what is under it", async () => {
  const files = {
    "packages/a/x.test.mjs": 'import "./x.mjs"; import "../../shared/s.mjs";',
    "packages/b/y.test.mjs": 'import "./y.mjs";',
  };
  const run = (command, edited, scope = "packages/a") =>
    coverageInScope({
      command,
      scope,
      log: "",
      edited,
      cwd: "/repo",
      read: async (path) => files[path] ?? null,
      listTests: async () => Object.keys(files),
    });
  assert.equal(await run("npm run check", ["packages/b/y.mjs"], ""), undefined);
  assert.equal(await run("npm run check", ["packages/a/x.mjs"]), "yes");
  assert.deepEqual(await run("npm run check", ["packages/a/x.mjs", "packages/ab/z.mjs"]), {
    covered: new Set(["packages/a/x.mjs"]),
    why: "scope",
  });
  assert.equal(await run("node --test", ["packages/a/x.mjs", "shared/s.mjs"]), "yes");
  assert.deepEqual(await run("node --test", ["packages/a/x.mjs", "packages/b/y.mjs"]), {
    covered: new Set(["packages/a/x.mjs"]),
    why: "no",
  });
});
