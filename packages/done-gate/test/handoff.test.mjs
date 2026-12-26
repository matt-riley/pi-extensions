import { test } from "node:test";
import assert from "node:assert/strict";

import { brokenCommands, commandsToRun, handoffReminder } from "../handoff.mjs";

const block = (command, language = "bash") => `Next:\n\n\`\`\`${language}\n${command}\n\`\`\`\n`;

test("a placeholder in a command to run is found", () => {
  for (const [reply, expected] of [
    ["If it lists one, run `nc -6 -vz -G 3 <public-ipv6> 22` first.", "<public-ipv6>"],
    ["**Run:** `ssh root@<hetzner-ip>`", "<hetzner-ip>"],
    [block("gh api repos/<owner>/app"), "<owner>"],
    [block('curl -H "x: 1" --user=<your name>', "sh"), "<your name>"],
  ])
    assert.deepEqual(brokenCommands(reply), { placeholders: [expected], scripts: [] }, reply);
});

test("a script run from /tmp is found, also over ssh", () => {
  for (const [reply, expected] of [
    [
      block(
        "ssh -t mothra 'sudo systemctl stop x && sudo bash /tmp/mothra-stability.sh && sudo reboot'",
      ),
      "/tmp/mothra-stability.sh",
    ],
    [block("sudo sh /tmp/usb-identify.sh"), "/tmp/usb-identify.sh"],
    ["Then run `/tmp/setup.sh --all`.", "/tmp/setup.sh"],
  ])
    assert.deepEqual(brokenCommands(reply), { placeholders: [], scripts: [expected] }, reply);
});

test("usage notes, output and ordinary shell are left alone", () => {
  for (const reply of [
    "Single-package tests: `node --test packages/<name>`.",
    "read the job step (`gh run view <id> --json jobs`)",
    "You can now run `/deslop <file>`.",
    "Full output: `/tmp/check.log`",
    block("npm run <name>", "text"),
    block("sort <in >out"),
    block("mkdir -p /tmp/iso && ls /tmp/iso"),
    block("VERIFY_REPORTS=/tmp/reports mise run check"),
    block("curl -fsSo /tmp/install.sh https://example.com/i && sh /tmp/install.sh"),
    block("cat > page.html <<'EOF'\n <title>\nEOF"),
    block("echo '<b>done</b>'"),
    undefined,
  ])
    assert.equal(handoffReminder(reply), null, String(reply));
});

test("the reminder says what is wrong and how to put it right", () => {
  const text = handoffReminder(block("ssh <host> 'sh /tmp/a.sh'"));
  assert.match(text, /`<host>` is not filled in\. Look the value up and put it in/);
  assert.match(text, /`\/tmp\/a\.sh` is in \/tmp, which is emptied when that machine restarts\./);
  assert.match(text, /Reply with only the corrected command/);
  assert.deepEqual(commandsToRun("Run `ls` and `pwd`"), ["ls"]);
});
