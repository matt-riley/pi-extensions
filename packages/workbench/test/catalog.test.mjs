import assert from "node:assert/strict";
import { test } from "node:test";

test("command search matches intent, requires every word, and discovers loaded prompts", async () => {
  const { commandCatalog, searchItems } = await import("../catalog.mjs");
  const items = commandCatalog([
    { name: "review", description: "Review the current changes", source: "prompt" },
  ]);
  assert.equal(searchItems(items, "previous conversation")[0].command, "/resume");
  assert.equal(searchItems(items, "file reference")[0].id, "files");
  assert.equal(searchItems(items, "review")[0].command, "/review");
  assert.equal(searchItems(items, "review nonexistent").length, 0);
  assert.equal(items.filter((item) => item.command === "/review").length, 1);
  assert.ok(!items.some((item) => item.command === "/ui"));
  assert.ok(!items.some((item) => item.command === "/subagents"));
  assert.equal(
    commandCatalog([{ name: "subagents" }]).filter((item) => item.command === "/subagents").length,
    1,
  );
});

test("intent searches offer safe inspection first and distinguish three ways to return", async () => {
  const { commandCatalog, searchItems } = await import("../catalog.mjs");
  const items = commandCatalog([
    { name: "undo", source: "extension" },
    { name: "diff-turn", source: "extension" },
    { name: "handoff", source: "prompt" },
    { name: "catchup", source: "prompt" },
  ]);
  assert.deepEqual(
    searchItems(items, "undo last turn").map((i) => i.command),
    ["/diff-turn", "/undo"],
  );
  assert.deepEqual(
    searchItems(items, "where did I leave off").map((i) => [i.label, i.command]),
    [
      ["Reopen a conversation", "/resume"],
      ["Catch me up in this session", "/catchup"],
      ["Resume from a saved handoff", "/handoff resume"],
    ],
  );
  assert.ok(items.some((i) => i.command === "/handoff"));
  assert.deepEqual(searchItems(commandCatalog([]), "undo last turn"), []);
});

test("references are plain quoted paths, never auto-expanded attachments or shell commands", async () => {
  const { referenceText } = await import("../catalog.mjs");
  assert.equal(referenceText("/repo", "src/a b.ts", "/repo"), '"src/a b.ts"');
  assert.equal(referenceText("/repo", "a\nb.ts", "/repo/src"), '"../a\\nb.ts"');
});

test("collection commands are categorized with aliases only when loaded", async () => {
  const { commandCatalog, searchItems } = await import("../catalog.mjs");
  const unloaded = commandCatalog([]);
  for (const cmd of [
    "/doctor",
    "/usage",
    "/improve",
    "/safe-compact",
    "/safe-compact-plan",
    "/safe-compact-info",
    "/exit",
  ]) {
    assert.ok(!unloaded.some((item) => item.command === cmd), `${cmd} should require being loaded`);
  }

  const loaded = commandCatalog([
    { name: "doctor" },
    { name: "usage" },
    { name: "improve" },
    { name: "safe-compact" },
    { name: "safe-compact-plan" },
    { name: "safe-compact-info" },
    { name: "exit" },
  ]);
  assert.equal(searchItems(loaded, "diagnose")[0].command, "/doctor");
  assert.equal(searchItems(loaded, "/doctor")[0].command, "/doctor");
  assert.equal(searchItems(loaded, "spend")[0].command, "/usage");
  assert.equal(searchItems(loaded, "coach")[0].command, "/improve");
  assert.equal(searchItems(loaded, "dry run compact")[0].command, "/safe-compact-plan");
  assert.equal(searchItems(loaded, "thresholds compact")[0].command, "/safe-compact-info");
  assert.equal(searchItems(loaded, "compress context")[0].command, "/safe-compact");
  assert.equal(searchItems(loaded, "quit")[0].command, "/exit");

  const byCommand = new Map(loaded.map((item) => [item.command, item]));
  for (const ro of [
    "/doctor",
    "/usage",
    "/hotkeys",
    "/session",
    "/safe-compact-plan",
    "/safe-compact-info",
  ]) {
    assert.equal(byCommand.get(ro).readOnly, true, `${ro} should be readOnly`);
  }
  for (const mut of ["/resume", "/improve", "/safe-compact", "/exit"]) {
    assert.equal(byCommand.get(mut).readOnly, false, `${mut} should not be readOnly`);
  }
});

test("prompt templates are grouped and ordered by workflow stage", async () => {
  const { commandCatalog } = await import("../catalog.mjs");
  const items = commandCatalog([
    { name: "retro", source: "prompt", description: "Retro" },
    { name: "ship", source: "prompt", description: "Ship" },
    { name: "review", source: "prompt", description: "Review" },
    { name: "test", source: "prompt", description: "Test" },
    { name: "explain", source: "prompt", description: "Explain" },
    { name: "design", source: "prompt", description: "Design" },
    { name: "custom-prompt", source: "prompt", description: "Custom" },
  ]);
  const prompts = items.filter((item) =>
    ["/design", "/explain", "/test", "/review", "/ship", "/retro", "/custom-prompt"].includes(
      item.command,
    ),
  );
  assert.deepEqual(
    prompts.map((item) => [item.command, item.group]),
    [
      ["/design", "Plan"],
      ["/explain", "Explore"],
      ["/test", "Verify"],
      ["/review", "Review"],
      ["/ship", "Ship"],
      ["/retro", "Session"],
      ["/custom-prompt", "Prompts"],
    ],
  );
});
