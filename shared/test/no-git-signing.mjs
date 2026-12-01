// Test helper: stop `git commit` and `git tag` in fixture repos from signing.
//
// A machine with `commit.gpgsign=true` in its global config makes every fixture
// commit call the signer, which fails or prompts. Config handed to git through
// GIT_CONFIG_COUNT/KEY_n/VALUE_n outranks every config file, and child processes
// inherit it, so one call near the top of a test file covers all its git calls.

const SETTINGS = [
  ["commit.gpgsign", "false"],
  ["tag.gpgsign", "false"],
];

/** Add the settings to `env` (default `process.env`), keeping any entries already there. */
export function disableGitSigning(env = process.env) {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  let next = Number.isInteger(count) && count > 0 ? count : 0;
  for (const [key, value] of SETTINGS) {
    let slot = -1;
    for (let i = 0; i < next; i += 1) if (env[`GIT_CONFIG_KEY_${i}`] === key) slot = i;
    if (slot === -1) slot = next++;
    env[`GIT_CONFIG_KEY_${slot}`] = key;
    env[`GIT_CONFIG_VALUE_${slot}`] = value;
  }
  env.GIT_CONFIG_COUNT = String(next);
  return env;
}
