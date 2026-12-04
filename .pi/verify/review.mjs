#!/usr/bin/env node
// Run on Rex with pi and terminal-browser on PATH. Uses a disposable session, no model calls.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const run = (bin, ...args) => execFileSync(bin, args, { encoding: "utf8", timeout: 20000 });
const rex = (...args) => run("rex", ...args);
async function waitFor(read, message) {
  const deadline = Date.now() + 15000;
  do {
    const value = read();
    if (value) return value;
    await sleep(200);
  } while (Date.now() < deadline);
  assert.fail(message);
}
const dir = mkdtempSync(join(tmpdir(), "pi-review-rex-"));
const seed = join(dir, "seed.mjs");
const title = "Review acceptance";
const draft = "Rerun the benchmark.";
let session;
try {
  writeFileSync(seed, `export default function (pi) {
    pi.on("session_start", () => pi.appendEntry("interactive-response", {
      title: ${JSON.stringify(title)},
      blocks: [{ kind: "text", heading: "Fixture", items: ["Choose one follow-up."] }],
      followups: [${JSON.stringify(draft)}],
    }));
  }`);
  const created = JSON.parse(
    rex("new", "pi-review-test-" + process.pid, "--shell=none", "--keep-open", "--json", "--cwd", dir, "--",
      "env", "PATH=" + process.env.PATH, "PI_CODING_AGENT_DIR=" + join(dir, "agent"), "pi",
      "--no-extensions", "--no-mcp", "--no-skills", "--no-session", "--no-context-files",
      "--provider", "openai", "--model", "gpt-4o-mini", "--api-key", "fixture",
      "-e", join(root, "packages/review/index.ts"), "-e", seed),
  );
  session = created.session_id;
  const [editor] = created.initial_windows[0].block_ids;
  const blocks = () => JSON.parse(rex("block", "ls", "-s", session, "--json")).blocks;
  const editPane = (command, ...args) => rex(command, "-s", session, "-b", editor, ...args);
  const capture = () => editPane("capture", "--unwrap");
  assert.ok(session && editor, "fixture Pi session and pane");
  await waitFor(() => capture().includes("gpt-4o-mini"), "Pi did not start. Screen:\n" + capture());
  const sibling = JSON.parse(editPane("split", "--split=below", "--focus=false",
    "--shell=none", "--json", "--", "sleep", "90")).block_ids[0];
  assert.ok(sibling, "unrelated sibling pane");
  editPane("send", "/view response");
  editPane("send-key", "enter");
  const viewer = await waitFor(() => {
    const ids = new Set(blocks().map((block) => block.block_id));
    return JSON.parse(run("terminal-browser", "ls", "--all", "--json")).browsers.find(
      (browser) => ids.has(browser.pane.pane) && browser.tabs.some((tab) => tab.title === title),
    );
  }, "Pi did not open a Rex viewer. Screen:\n" + capture());
  const page = viewer.tabs.find((tab) => tab.title === title);
  assert.ok(page.url.startsWith("http://127.0.0.1:"));
  assert.notEqual(viewer.pane.pane, editor);
  assert.notEqual(viewer.pane.pane, sibling);
  const invalid = await fetch(page.url, {
    method: "POST",
    headers: { Origin: new URL(page.url).origin },
    body: new URLSearchParams({ id: "2" }),
  });
  assert.equal(invalid.status, 400);
  assert.ok(blocks().some((block) => block.block_id === viewer.pane.pane));
  run("terminal-browser", "action", "--browser", viewer.key, "--", "eval",
    "setTimeout(() => { document.querySelector('input[name=id]').click(); document.querySelector('form').requestSubmit(); }, 300); true");
  await waitFor(() => !blocks().some((block) => block.block_id === viewer.pane.pane),
    "successful selection did not close its viewer split. Screen:\n" + capture());
  await waitFor(() => capture().includes(draft), "follow-up was not visible in Pi");
  assert.deepEqual(blocks().map((block) => block.block_id).sort(), [editor, sibling].sort());
  console.log("ok: invalid selection kept the viewer; valid selection drafted in Pi and closed only the viewer");
  console.log("Real Rex/Pi review acceptance at " + run("git", "-C", root, "rev-parse", "--short", "HEAD").trim());
} finally {
  try {
    if (session) rex("kill", session);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
