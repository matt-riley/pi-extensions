import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  SCAFFOLD_KINDS,
  defaultScaffoldDir,
  detectScaffoldKinds,
  parseScaffoldArgs,
  scaffoldRule,
} from "../lint-scaffold.mjs";

const dirs = [];
after(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "lint-scaffold-"));
  dirs.push(d);
  return d;
}

test("detectScaffoldKinds reads marker files", () => {
  const root = tmp();
  assert.deepEqual(detectScaffoldKinds(root), []);
  writeFileSync(join(root, "tsconfig.json"), "{}");
  assert.deepEqual(detectScaffoldKinds(root), ["typescript"]);
  writeFileSync(join(root, "go.mod"), "module x\n");
  assert.deepEqual(detectScaffoldKinds(root), ["typescript", "go-ruleguard", "go-analysis"]);
  for (const kind of detectScaffoldKinds(root)) assert.ok(SCAFFOLD_KINDS.includes(kind));
});

test("defaultScaffoldDir lives under .pi/lint-rules", () => {
  assert.equal(
    defaultScaffoldDir("/repo", "no-x", "typescript"),
    join("/repo", ".pi", "lint-rules", "no-x"),
  );
});

test("scaffoldRule writes files and refuses to overwrite", () => {
  const dir = join(tmp(), "out");
  const written = scaffoldRule({ kind: "typescript", name: "no-x", dir });
  assert.ok(written.files.includes("plugin.mjs"));
  assert.ok(existsSync(join(dir, "plugin.mjs")));
  assert.throws(() => scaffoldRule({ kind: "typescript", name: "no-x", dir }), /already exists/);
  assert.throws(() => scaffoldRule({ kind: "nope", name: "no-x", dir }), /Unknown scaffold kind/);
  assert.throws(() => scaffoldRule({ kind: "typescript", name: "Bad", dir }), /kebab-case/);
});

test("parseScaffoldArgs requires kind, name and --dir", () => {
  assert.deepEqual(parseScaffoldArgs(["typescript", "no-x", "--dir", "d"]), {
    kind: "typescript",
    name: "no-x",
    dir: "d",
  });
  assert.throws(() => parseScaffoldArgs(["typescript", "no-x"]), /Usage/);
  assert.throws(() => parseScaffoldArgs(["typescript", "no-x", "--bad"]), /Unknown argument/);
});
