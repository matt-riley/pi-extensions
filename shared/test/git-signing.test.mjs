import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { disableGitSigning } from "./no-git-signing.mjs";

/** A throwaway repo whose global git config signs every commit with a signer that always fails. */
function signingRepo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "git-signing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, "global.gitconfig");
  writeFileSync(
    config,
    "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n[user]\n\tname = t\n\temail = t@example.invalid\n",
  );
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  delete env.GIT_CONFIG_COUNT;
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
  git("init", "-q");
  return { env, git };
}

test("a commit fails under a signing global config until signing is disabled", (t) => {
  const { env, git } = signingRepo(t);
  assert.throws(() => git("commit", "-q", "--allow-empty", "-m", "unsigned"));
  disableGitSigning(env);
  git("commit", "-q", "--allow-empty", "-m", "unsigned");
});

test("disableGitSigning keeps config the environment already carries and is idempotent", () => {
  const env = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "keep",
  };
  disableGitSigning(env);
  disableGitSigning(env);
  assert.equal(env.GIT_CONFIG_COUNT, "3");
  assert.equal(env.GIT_CONFIG_KEY_0, "user.name");
  assert.equal(env.GIT_CONFIG_VALUE_0, "keep");
  assert.deepEqual(
    [1, 2].map((i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]),
    [
      ["commit.gpgsign", "false"],
      ["tag.gpgsign", "false"],
    ],
  );
});
