// The tool as the agent calls it: a fake pi, a real temporary repo with no git.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import piCodeSearchExtension from "../index.ts";

function setup(files) {
  const dir = mkdtempSync(join(tmpdir(), "code-search-ext-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const tools = {};
  piCodeSearchExtension({
    registerTool: (tool) => {
      tools[tool.name] = tool;
    },
    exec: async () => ({ code: 128, stdout: "", stderr: "not a git repository" }),
  });
  const ctx = { cwd: dir, hasUI: false };
  const search = async (params) =>
    (await tools.code_search.execute("call", params, undefined, undefined, ctx)).content[0].text;
  const refs = async (params) =>
    (await tools.find_references.execute("call", params, undefined, undefined, ctx)).content[0]
      .text;
  return { dir, tools, search, refs, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const SOURCE = [
  "export function retryDelay(attempt) {",
  "  const base = 100;",
  "  return base * 2 ** attempt;",
  "}",
  "",
  "export function other() {",
  "  return retryDelay(1);",
  "}",
].join("\n");

test("context=N returns the lines around each hit, ready to edit from", async () => {
  const t = setup({ "src/retry.mjs": SOURCE });
  try {
    const text = await t.search({ query: "base *", context: 1 });
    assert.match(text, /\[context=1\]/);
    assert.match(text, /2 \|   const base = 100;/);
    assert.match(text, /> 3 \|   return base \* 2 \*\* attempt;/);
    assert.match(text, /4 \| }/);
  } finally {
    t.done();
  }
});

test("without context a hit is the one line, as before", async () => {
  const t = setup({ "src/retry.mjs": SOURCE });
  try {
    const text = await t.search({ query: "base *" });
    assert.match(text, /src\/retry\.mjs:3:/);
    assert.doesNotMatch(text, /\|/);
  } finally {
    t.done();
  }
});

test("two searches run side by side each come back labelled and complete", async () => {
  const t = setup({ "src/retry.mjs": SOURCE, "docs/notes.md": "retryDelay is documented here\n" });
  try {
    const [inSrc, inDocs] = await Promise.all([
      t.search({ query: "retryDelay", path: "src", context: 1 }),
      t.search({ query: "retryDelay", path: "docs" }),
    ]);
    assert.match(inSrc, /\[path=src, context=1\]/);
    assert.match(inSrc, /src\/retry\.mjs/);
    assert.doesNotMatch(inSrc, /docs\/notes\.md/);
    assert.match(inDocs, /\[path=docs\]/);
    assert.match(inDocs, /docs\/notes\.md/);
  } finally {
    t.done();
  }
});

test("a cursor from a search without context still pages with context set", async () => {
  const many = Array.from({ length: 12 }, (_, i) => `const v${i} = "marker";`).join("\n");
  const t = setup({ "a.mjs": many });
  try {
    const first = await t.search({ query: "marker", maxResults: 3 });
    const cursor = /cursor="([^"]+)"/.exec(first)?.[1];
    assert.ok(cursor, first);
    const next = await t.search({ query: "marker", maxResults: 3, cursor, context: 1 });
    assert.doesNotMatch(next, /failed/);
    assert.match(next, /\|/);
  } finally {
    t.done();
  }
});

test("find_references is deferred, read-only, validates input, and traces aliased callers", async () => {
  const t = setup({
    "src/retry.mjs": SOURCE,
    "src/app.mjs": [
      'import { retryDelay as backoff } from "./retry.mjs";',
      "export const wait = backoff(2);",
    ].join("\n"),
  });
  try {
    assert.equal(t.tools.find_references.exposure, "deferred");
    assert.equal(t.tools.find_references.annotations?.readOnlyHint, true);

    const rejected = await t.refs({});
    assert.match(rejected, /Rejected: provide at least one of symbol or file/);

    const badPath = await t.refs({ file: "../escape.mjs" });
    assert.match(badPath, /Rejected:/);

    const out = await t.refs({ file: "src/retry.mjs", symbol: "retryDelay" });
    assert.match(out, /# find_references "retryDelay" in src\/retry\.mjs/);
    assert.match(out, /src\/app\.mjs:1  \(import, as backoff\)/);
    assert.match(out, /src\/app\.mjs:2  \(as backoff\)/);
    assert.match(out, /export const wait = backoff\(2\);/);
    assert.match(out, /src\/retry\.mjs:7/);
  } finally {
    t.done();
  }
});

test('code_search path "." (and other spellings of the repo root) searches the whole repo, like no path', async () => {
  const t = setup({ "src/retry.mjs": SOURCE, "docs/notes.md": "retryDelay is documented here\n" });
  try {
    const noPath = await t.search({ query: "retryDelay" });
    assert.match(noPath, /src\/retry\.mjs/);
    assert.match(noPath, /docs\/notes\.md/);
    for (const path of [".", "./", ".///", "././", "@.", ".\\"]) {
      const text = await t.search({ query: "retryDelay", path });
      assert.equal(
        text,
        noPath,
        `path ${JSON.stringify(path)} should search the whole repo like no path`,
      );
    }
  } finally {
    t.done();
  }
});

test('code_search accepts "./"-prefixed relative paths the same as the bare path', async () => {
  const t = setup({ "src/retry.mjs": SOURCE, "docs/notes.md": "retryDelay is documented here\n" });
  try {
    const bare = await t.search({ query: "retryDelay", path: "src" });
    assert.match(bare, /\[path=src\]/);
    for (const path of ["./src", "./src/", ".//src", "src/."]) {
      assert.equal(
        await t.search({ query: "retryDelay", path }),
        bare,
        `path ${JSON.stringify(path)}`,
      );
    }
  } finally {
    t.done();
  }
});

test('code_search still rejects "..", paths outside the root and absolute paths', async () => {
  const t = setup({ "src/retry.mjs": SOURCE });
  try {
    for (const path of ["..", "../x", "./../x", "../"]) {
      assert.match(
        await t.search({ query: "retryDelay", path }),
        /Rejected: "\.\." is not allowed in paths/,
        path,
      );
    }
    for (const path of ["/etc", "/"]) {
      assert.match(
        await t.search({ query: "retryDelay", path }),
        /Rejected: absolute paths are not allowed/,
        path,
      );
    }
  } finally {
    t.done();
  }
});
