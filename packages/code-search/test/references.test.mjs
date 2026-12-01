import { test } from "node:test";
import assert from "node:assert/strict";
import { loadImportGraph } from "../../../shared/import-graph.mjs";
import { parseFilePayload } from "../cache.mjs";
import { findReferences } from "../references.mjs";

async function buildFixture(sources) {
  const files = {};
  for (const [rel, text] of Object.entries(sources)) {
    const payload = parseFilePayload(text, rel);
    files[rel] = {
      mtimeMs: 1,
      size: text.length,
      lang: payload.lang,
      symbolCount: payload.symbols.total,
      symbolsTruncated: payload.symbols.truncated,
      symbols: payload.symbols.list,
      imports: payload.imports,
      reexports: payload.reexports,
    };
  }
  const cache = { version: 1, root: "/repo", builtAt: 1, files };
  const readFile = async (rel) => sources[rel] ?? null;
  const graph = await loadImportGraph({ files: Object.keys(files), readFile });
  return { cache, graph, readFile };
}

test("findReferences(file): lists direct importers and transitive barrel importers", async () => {
  const fx = await buildFixture({
    "src/core.ts":
      "export function compute(x: number) { return x + 1; }\nexport type Val = number;\n",
    "src/barrel.ts": 'export * from "./core";\n',
    "src/direct.ts": 'import { compute } from "./core";\ncompute(1);\n',
    "src/types.ts": 'import type { Val } from "./core";\nexport type V = Val;\n',
    "src/via-barrel.ts": 'import { compute } from "./barrel";\ncompute(2);\n',
    "src/unrelated.ts": "export const x = 1;\n",
  });

  const res = await findReferences({ file: "src/core.ts", ...fx });
  assert.equal(res.truncated, false);
  assert.equal(res.references.length, 0);
  const byRel = new Map(res.importers.map((i) => [i.rel, i]));
  assert.equal(byRel.size, 4);
  assert.equal(byRel.get("src/barrel.ts")?.kind, "reexport");
  assert.equal(byRel.get("src/barrel.ts")?.via, null);
  assert.equal(byRel.get("src/direct.ts")?.kind, "import");
  assert.equal(byRel.get("src/types.ts")?.kind, "type");
  assert.equal(byRel.get("src/via-barrel.ts")?.kind, "import");
  assert.equal(byRel.get("src/via-barrel.ts")?.via, "src/barrel.ts");
  assert.ok(!byRel.has("src/unrelated.ts"));
});

test("findReferences(file, symbol): finds call sites, skips definition & import lines, ignores other imports", async () => {
  const fx = await buildFixture({
    "src/math.mjs": [
      "export function add(a, b) {",
      "  return a + b;",
      "}",
      "export function double(a) {",
      "  return add(a, a);",
      "}",
      "export function sub(a, b) {",
      "  return a - b;",
      "}",
    ].join("\n"),
    "src/use-add.mjs": [
      'import { add } from "./math.mjs";',
      "export const sum = add(1, 2);",
      "// addMore and my_add should not match",
      "const addMore = 1;",
    ].join("\n"),
    "src/use-sub.mjs": [
      'import { sub } from "./math.mjs";',
      "function add() {}",
      "export const d = sub(3, 1) + add();",
    ].join("\n"),
  });

  const res = await findReferences({ file: "src/math.mjs", symbol: "add", ...fx });
  assert.deepEqual(
    res.importers.map((i) => i.rel),
    ["src/use-add.mjs"],
  );
  // Internal call site in src/math.mjs:5 + call site in src/use-add.mjs:2;
  // definition line src/math.mjs:1, import line src/use-add.mjs:1, and partial words are skipped.
  assert.deepEqual(res.references, [
    { rel: "src/math.mjs", line: 5, text: "return add(a, a);", alias: null },
    { rel: "src/use-add.mjs", line: 2, text: "export const sum = add(1, 2);", alias: null },
  ]);
});

test("findReferences: handles aliased imports and renamed re-export chains", async () => {
  const fx = await buildFixture({
    "src/real.mjs": "export function fetchData() { return 1; }\n",
    "src/alias.mjs": [
      'import { fetchData as load } from "./real.mjs";',
      "export function run() {",
      "  return load();",
      "}",
    ].join("\n"),
    "src/barrel.mjs": 'export { fetchData as getData } from "./real.mjs";\n',
    "src/consumer.mjs": [
      'import { getData as pull } from "./barrel.mjs";',
      "export const out = pull();",
    ].join("\n"),
  });

  const res = await findReferences({ file: "src/real.mjs", symbol: "fetchData", ...fx });
  const aliasImp = res.importers.find((i) => i.rel === "src/alias.mjs");
  assert.deepEqual(aliasImp?.aliases, ["load"]);
  const consumerImp = res.importers.find((i) => i.rel === "src/consumer.mjs");
  assert.equal(consumerImp?.via, "src/barrel.mjs");
  assert.deepEqual(consumerImp?.aliases, ["pull"]);

  assert.deepEqual(res.references, [
    { rel: "src/alias.mjs", line: 3, text: "return load();", alias: "load" },
    { rel: "src/consumer.mjs", line: 2, text: "export const out = pull();", alias: "pull" },
  ]);
});

test("findReferences: handles default imports and namespace imports", async () => {
  const fx = await buildFixture({
    "src/helper.mjs": [
      "export default function helper(x) { return x; }",
      "export function ping() { return 'pong'; }",
    ].join("\n"),
    "src/use-default.mjs": [
      'import myHelper from "./helper.mjs";',
      "export const v = myHelper(42);",
    ].join("\n"),
    "src/use-ns.mjs": ['import * as H from "./helper.mjs";', "export const p = H.ping();"].join(
      "\n",
    ),
  });

  const defRes = await findReferences({ file: "src/helper.mjs", symbol: "helper", ...fx });
  assert.deepEqual(defRes.references, [
    {
      rel: "src/use-default.mjs",
      line: 2,
      text: "export const v = myHelper(42);",
      alias: "myHelper",
    },
  ]);

  const nsRes = await findReferences({ file: "src/helper.mjs", symbol: "ping", ...fx });
  assert.deepEqual(nsRes.references, [
    { rel: "src/use-ns.mjs", line: 2, text: "export const p = H.ping();", alias: "H.ping" },
  ]);
});

test("findReferences(symbol only): scans across the repo and follows aliased imports", async () => {
  const fx = await buildFixture({
    "src/a.mjs": "export function formatDate(d) { return String(d); }\n",
    "src/b.mjs": [
      'import { formatDate as fmt } from "./a.mjs";',
      "export const s = fmt(new Date());",
    ].join("\n"),
    "src/c.py": ["def caller():", "    return formatDate(123)"].join("\n"),
    "assets/logo.png": "formatDate binary bytes",
  });

  const res = await findReferences({ symbol: "formatDate", ...fx });
  assert.deepEqual(
    res.importers.map((i) => i.rel),
    ["src/b.mjs"],
  );
  assert.deepEqual(res.references, [
    { rel: "src/b.mjs", line: 2, text: "export const s = fmt(new Date());", alias: "fmt" },
    { rel: "src/c.py", line: 2, text: "return formatDate(123)", alias: null },
  ]);
});

test("findReferences: skips multi-line import blocks", async () => {
  const fx = await buildFixture({
    "src/mod.mjs": "export function alpha() {}\nexport function beta() {}\n",
    "src/app.mjs": ["import {", "  alpha,", "  beta,", '} from "./mod.mjs";', "alpha();"].join(
      "\n",
    ),
  });

  const res = await findReferences({ file: "src/mod.mjs", symbol: "alpha", ...fx });
  assert.deepEqual(res.references, [
    { rel: "src/app.mjs", line: 5, text: "alpha();", alias: null },
  ]);
});

test("findReferences: re-export cycles terminate cleanly", async () => {
  const fx = await buildFixture({
    "src/a.mjs": 'export * from "./b.mjs";\nexport function item() {}\n',
    "src/b.mjs": 'export * from "./a.mjs";\n',
    "src/c.mjs": 'import { item } from "./b.mjs";\nitem();\n',
  });

  const res = await findReferences({ file: "src/a.mjs", symbol: "item", ...fx });
  assert.ok(res.importers.some((i) => i.rel === "src/b.mjs"));
  assert.ok(res.importers.some((i) => i.rel === "src/c.mjs"));
  assert.deepEqual(res.references, [{ rel: "src/c.mjs", line: 2, text: "item();", alias: null }]);
});

test("findReferences: respects limit and marks truncated", async () => {
  const calls = Array.from({ length: 10 }, (_, i) => `fn(${i});`).join("\n");
  const fx = await buildFixture({
    "src/fn.mjs": "export function fn(n) { return n; }\n",
    "src/caller.mjs": `import { fn } from "./fn.mjs";\n${calls}\n`,
  });

  const res = await findReferences({ file: "src/fn.mjs", symbol: "fn", limit: 3, ...fx });
  assert.equal(res.references.length, 3);
  assert.equal(res.truncated, true);
});

test("findReferences: handles missing inputs, missing file, and did-you-mean suggestions", async () => {
  const fx = await buildFixture({
    "src/a.mjs": "export function greeter() {}\n",
  });

  const empty = await findReferences({ ...fx });
  assert.match(empty.note, /provide symbol, file, or both/);

  const missing = await findReferences({ file: "src/nope.mjs", ...fx });
  assert.match(missing.note, /not found in the inventory/);

  const typo = await findReferences({ symbol: "greetr", ...fx });
  assert.equal(typo.references.length, 0);
  assert.match(typo.note, /did you mean: greeter/);
});
