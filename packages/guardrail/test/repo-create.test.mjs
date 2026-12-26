import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { missingRepoFiles, repoCreateSources } from "../repo-create.mjs";

const sources = (command) => repoCreateSources(command, "/work/app");

test("finds the folder a new GitHub repository is made from", () => {
  for (const [command, expected] of [
    ["gh repo create me/app --private --source=. --remote=origin", "/work/app"],
    ["gh repo create me/app --public --source . --push", "/work/app"],
    ["gh repo create me/app -s ../lib --private", "/work/lib"],
    ["rtk gh repo create me/app --source=.", "/work/app"],
    ["set -eu\ngit commit -m 'feat: a'\ngh repo create me/app --source . --push", "/work/app"],
    ["cat README.md | head -75; cd mothra; gh repo create me/app --source=.", "/work/app/mothra"],
    ["cd /srv/x && gh repo create me/app --source 'my site'", "/srv/x/my site"],
    ["cd ~/code && gh repo create me/app --source=.", join(homedir(), "code")],
  ])
    assert.deepEqual(sources(command), [expected], command);
});

test("ignores what it cannot place and what is not a new repository from a folder", () => {
  for (const command of [
    "gh repo create me/app --private",
    "gh repo create me/app --template me/site --source=.",
    'cd "$DIR" && gh repo create me/app --source=.',
    "gh repo create me/app --source=$PWD",
    "gh repo view me/app",
    "echo 'gh repo create me/app --source=.'",
    "cat <<'EOF'\ngh repo create me/app --source=.\nEOF",
    "",
  ])
    assert.deepEqual(sources(command), [], command);
  assert.deepEqual(repoCreateSources(undefined, "/work"), []);
});

test("names the required files the folder does not have", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-create-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const command = "gh repo create me/app --source=.";
  const required = [".github/renovate.json", "LICENSE"];
  assert.deepEqual(missingRepoFiles({ command, cwd, required }), {
    directory: cwd,
    files: required,
  });
  mkdirSync(join(cwd, ".github"));
  writeFileSync(join(cwd, ".github", "renovate.json"), "{}");
  assert.deepEqual(missingRepoFiles({ command, cwd, required }).files, ["LICENSE"]);
  assert.equal(missingRepoFiles({ command, cwd, required: required.slice(0, 1) }), null);
  assert.equal(missingRepoFiles({ command, cwd, required: [] }), null);
  assert.equal(missingRepoFiles({ command: "ls", cwd, required }), null);
});
