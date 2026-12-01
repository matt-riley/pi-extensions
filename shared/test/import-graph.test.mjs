import { test } from "node:test";
import assert from "node:assert/strict";

import { collectEdges, findCycles, loadImportGraph } from "../import-graph.mjs";

const repo = (tree) =>
  loadImportGraph({ files: Object.keys(tree), readFile: async (rel) => tree[rel] ?? null });

// ---------------------------------------------------------------------------
// 1. TypeScript ESM extension remapping (.js -> .ts/.tsx/.d.ts, .mjs -> .mts, .cjs -> .cts)
// ---------------------------------------------------------------------------

test("TS ESM extension remapping resolves .js/.jsx/.mjs/.cjs to TS sources when literal is absent", async () => {
  const graph = await repo({
    "src/index.ts": "",
    "src/util.ts": "",
    "src/view.tsx": "",
    "src/types.d.ts": "",
    "src/esm.mts": "",
    "src/cjs.cts": "",
    "src/both.js": "",
    "src/both.ts": "",
  });

  assert.deepEqual(graph.resolve("./util.js", "src/index.ts"), {
    type: "file",
    rel: "src/util.ts",
  });
  assert.deepEqual(graph.resolve("./view.js", "src/index.ts"), {
    type: "file",
    rel: "src/view.tsx",
  });
  assert.deepEqual(graph.resolve("./view.jsx", "src/index.ts"), {
    type: "file",
    rel: "src/view.tsx",
  });
  assert.deepEqual(graph.resolve("./types.js", "src/index.ts"), {
    type: "file",
    rel: "src/types.d.ts",
  });
  assert.deepEqual(graph.resolve("./esm.mjs", "src/index.ts"), {
    type: "file",
    rel: "src/esm.mts",
  });
  assert.deepEqual(graph.resolve("./cjs.cjs", "src/index.ts"), {
    type: "file",
    rel: "src/cjs.cts",
  });
  // Literal .js wins when it actually exists alongside .ts
  assert.deepEqual(graph.resolve("./both.js", "src/index.ts"), {
    type: "file",
    rel: "src/both.js",
  });
});

test("TS ESM remapping also applies through tsconfig path aliases", async () => {
  const graph = await repo({
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["src/*"] } } }),
    "src/helper.ts": "",
  });
  assert.deepEqual(graph.resolve("@/helper.js", "src/index.ts"), {
    type: "file",
    rel: "src/helper.ts",
  });
});

// ---------------------------------------------------------------------------
// 2. package.json exports, main, and #subpath imports
// ---------------------------------------------------------------------------

test("workspace package.json exports: string, shorthand conditional object, and subpath map", async () => {
  const graph = await repo({
    "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
    "packages/str/package.json": JSON.stringify({
      name: "@acme/str",
      exports: "./src/entry.js",
    }),
    "packages/str/src/entry.ts": "",

    "packages/cond/package.json": JSON.stringify({
      name: "@acme/cond",
      exports: {
        types: "./dist/index.d.ts",
        import: "./src/esm.js",
        default: "./src/fallback.js",
      },
    }),
    "packages/cond/src/esm.ts": "",

    "packages/sub/package.json": JSON.stringify({
      name: "@acme/sub",
      exports: {
        ".": { import: "./src/index.js" },
        "./utils": { node: { import: "./src/utils.js" } },
        "./features/*": "./src/features/*.js",
        "./private": null,
      },
    }),
    "packages/sub/src/index.ts": "",
    "packages/sub/src/utils.ts": "",
    "packages/sub/src/features/auth.ts": "",
    "packages/sub/src/private.ts": "",
  });

  assert.deepEqual(graph.resolve("@acme/str", "src/app.ts"), {
    type: "file",
    rel: "packages/str/src/entry.ts",
  });
  assert.deepEqual(graph.resolve("@acme/cond", "src/app.ts"), {
    type: "file",
    rel: "packages/cond/src/esm.ts",
  });
  assert.deepEqual(graph.resolve("@acme/sub", "src/app.ts"), {
    type: "file",
    rel: "packages/sub/src/index.ts",
  });
  assert.deepEqual(graph.resolve("@acme/sub/utils", "src/app.ts"), {
    type: "file",
    rel: "packages/sub/src/utils.ts",
  });
  assert.deepEqual(graph.resolve("@acme/sub/features/auth", "src/app.ts"), {
    type: "file",
    rel: "packages/sub/src/features/auth.ts",
  });
  // Blocked (null) export and unlisted subpath are unresolved
  assert.equal(graph.resolve("@acme/sub/private", "src/app.ts").type, "unresolved");
  assert.equal(graph.resolve("@acme/sub/nope", "src/app.ts").type, "unresolved");
});

test("workspace package.json main field is used when exports is absent", async () => {
  const graph = await repo({
    "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
    "packages/lib/package.json": JSON.stringify({
      name: "my-lib",
      main: "./lib/entry.js",
    }),
    "packages/lib/lib/entry.ts": "",
    "packages/lib/extra.ts": "",
  });

  assert.deepEqual(graph.resolve("my-lib", "app.ts"), {
    type: "file",
    rel: "packages/lib/lib/entry.ts",
  });
  // Legacy subpath resolution when exports is absent
  assert.deepEqual(graph.resolve("my-lib/extra", "app.ts"), {
    type: "file",
    rel: "packages/lib/extra.ts",
  });
});

test("package.json #subpath imports resolve relative to nearest enclosing package.json", async () => {
  const graph = await repo({
    "package.json": JSON.stringify({
      name: "root",
      workspaces: ["packages/*"],
      imports: {
        "#config": "./src/root-config.ts",
        "#internal/*": {
          import: "./src/internal/*.js",
          default: "./src/fallback/*.js",
        },
        "#ext": "lodash/fp",
      },
    }),
    "src/root-config.ts": "",
    "src/internal/db.ts": "",
    "src/fallback/cache.ts": "",
    "packages/app/package.json": JSON.stringify({
      name: "app",
      imports: {
        "#config": "./src/app-config.ts",
      },
    }),
    "packages/app/src/app-config.ts": "",
    "packages/app/src/main.ts": "",
  });

  assert.deepEqual(graph.resolve("#config", "src/index.ts"), {
    type: "file",
    rel: "src/root-config.ts",
  });
  assert.deepEqual(graph.resolve("#config", "packages/app/src/main.ts"), {
    type: "file",
    rel: "packages/app/src/app-config.ts",
  });
  assert.deepEqual(graph.resolve("#internal/db", "src/index.ts"), {
    type: "file",
    rel: "src/internal/db.ts",
  });
  // Falls through conditional branches when first branch file doesn't exist
  assert.deepEqual(graph.resolve("#internal/cache", "src/index.ts"), {
    type: "file",
    rel: "src/fallback/cache.ts",
  });
  assert.deepEqual(graph.resolve("#ext", "src/index.ts"), {
    type: "external",
    pkg: "lodash",
  });
  assert.equal(graph.resolve("#internal/missing", "src/index.ts").type, "unresolved");
});

test("root package.json self-referencing works when exports is declared", async () => {
  const graph = await repo({
    "package.json": JSON.stringify({
      name: "@me/self",
      exports: {
        ".": "./src/index.ts",
        "./sub": "./src/sub.ts",
      },
    }),
    "src/index.ts": "",
    "src/sub.ts": "",
  });

  assert.deepEqual(graph.resolve("@me/self", "test/a.test.ts"), {
    type: "file",
    rel: "src/index.ts",
  });
  assert.deepEqual(graph.resolve("@me/self/sub", "test/a.test.ts"), {
    type: "file",
    rel: "src/sub.ts",
  });
});

// ---------------------------------------------------------------------------
// 3. pnpm-workspace.yaml
// ---------------------------------------------------------------------------

test("pnpm-workspace.yaml discovers workspace members with quotes, comments, and negations", async () => {
  const graph = await repo({
    "pnpm-workspace.yaml": [
      "# Monorepo workspaces",
      "packages:",
      "  - 'packages/*'",
      '  - "./apps/*" # trailing comment',
      "  - '!packages/ignored'",
      "catalog:",
      "  react: ^19.0.0",
    ].join("\n"),
    "packages/core/package.json": JSON.stringify({ name: "@mono/core" }),
    "packages/core/src/index.ts": "",
    "packages/ignored/package.json": JSON.stringify({ name: "@mono/ignored" }),
    "packages/ignored/src/index.ts": "",
    "apps/web/package.json": JSON.stringify({ name: "@mono/web", main: "./entry.ts" }),
    "apps/web/entry.ts": "",
  });

  assert.deepEqual(graph.resolve("@mono/core", "x.ts"), {
    type: "file",
    rel: "packages/core/src/index.ts",
  });
  assert.deepEqual(graph.resolve("@mono/web", "x.ts"), {
    type: "file",
    rel: "apps/web/entry.ts",
  });
  // Negated package is excluded from workspace map
  assert.deepEqual(graph.resolve("@mono/ignored", "x.ts"), {
    type: "external",
    pkg: "@mono/ignored",
  });
});

test("pnpm-workspace.yaml inline flow array works alongside root package.json workspaces", async () => {
  const graph = await repo({
    "package.json": JSON.stringify({ workspaces: ["libs/*"] }),
    "pnpm-workspace.yaml": "packages: ['services/*']\n",
    "libs/a/package.json": JSON.stringify({ name: "lib-a" }),
    "libs/a/index.ts": "",
    "services/api/package.json": JSON.stringify({ name: "svc-api" }),
    "services/api/index.ts": "",
  });

  assert.deepEqual(graph.resolve("lib-a", "x.ts"), { type: "file", rel: "libs/a/index.ts" });
  assert.deepEqual(graph.resolve("svc-api", "x.ts"), {
    type: "file",
    rel: "services/api/index.ts",
  });
});

// ---------------------------------------------------------------------------
// 4. tsconfig.json extends (chain + cycle guard) & multi-target paths
// ---------------------------------------------------------------------------

test("tsconfig.json extends follows relative chain, rebases baseUrl/paths, and handles JSONC", async () => {
  const graph = await repo({
    "tsconfig.json": `{
      // extends nested base config
      "extends": "./configs/tsconfig.base",
      "compilerOptions": {
        "paths": {
          "@app/*": ["src/app/*",],
        },
      },
    }`,
    "configs/tsconfig.base.json": JSON.stringify({
      extends: "./tsconfig.common.json",
      compilerOptions: {
        baseUrl: "..",
        paths: {
          "@shared/*": ["shared/*"],
        },
      },
    }),
    "configs/tsconfig.common.json": JSON.stringify({
      compilerOptions: {
        paths: {
          "@common/*": ["../common/*"],
        },
      },
    }),
    "src/app/home.ts": "",
    "shared/logger.ts": "",
    "common/types.ts": "",
  });

  assert.deepEqual(graph.resolve("@app/home", "src/index.ts"), {
    type: "file",
    rel: "src/app/home.ts",
  });
  assert.deepEqual(graph.resolve("@shared/logger", "src/index.ts"), {
    type: "file",
    rel: "shared/logger.ts",
  });
  assert.deepEqual(graph.resolve("@common/types", "src/index.ts"), {
    type: "file",
    rel: "common/types.ts",
  });
});

test("tsconfig.json extends cycle guard terminates without infinite loop", async () => {
  const graph = await repo({
    "tsconfig.json": JSON.stringify({
      extends: "./tsconfig.b.json",
      compilerOptions: { paths: { "@a/*": ["src/a/*"] } },
    }),
    "tsconfig.b.json": JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: { paths: { "@b/*": ["src/b/*"] } },
    }),
    "src/a/one.ts": "",
    "src/b/two.ts": "",
  });

  assert.deepEqual(graph.resolve("@a/one", "index.ts"), { type: "file", rel: "src/a/one.ts" });
  assert.deepEqual(graph.resolve("@b/two", "index.ts"), { type: "file", rel: "src/b/two.ts" });
});

test("tsconfig.json multi-target paths tries targets[0..n] in order", async () => {
  const graph = await repo({
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: {
          "@/*": ["generated/*", "src/*", "fallback/*"],
        },
      },
    }),
    "generated/gen.ts": "",
    "src/main.ts": "",
    "fallback/legacy.ts": "",
  });

  assert.deepEqual(graph.resolve("@/gen", "a.ts"), { type: "file", rel: "generated/gen.ts" });
  assert.deepEqual(graph.resolve("@/main", "a.ts"), { type: "file", rel: "src/main.ts" });
  assert.deepEqual(graph.resolve("@/legacy", "a.ts"), { type: "file", rel: "fallback/legacy.ts" });
  assert.equal(graph.resolve("@/missing", "a.ts").type, "unresolved");
});

test("tsconfig.json array extends (TS 5+) merges in order and ignores external extends", async () => {
  const graph = await repo({
    "tsconfig.json": JSON.stringify({
      extends: [
        "@tsconfig/node20/tsconfig.json",
        "./tsconfig.first.json",
        "./tsconfig.second.json",
      ],
    }),
    "tsconfig.first.json": JSON.stringify({
      compilerOptions: { paths: { "@x/*": ["first/*"], "@only-first/*": ["first/*"] } },
    }),
    "tsconfig.second.json": JSON.stringify({
      compilerOptions: { paths: { "@x/*": ["second/*"] } },
    }),
    "first/a.ts": "",
    "second/a.ts": "",
  });

  assert.deepEqual(graph.resolve("@x/a", "index.ts"), { type: "file", rel: "second/a.ts" });
  assert.deepEqual(graph.resolve("@only-first/a", "index.ts"), {
    type: "file",
    rel: "first/a.ts",
  });
});

// ---------------------------------------------------------------------------
// 5. Polyglot import extraction & resolution: Go, Python, Rust
// ---------------------------------------------------------------------------

async function scanPolyglot(tree, targetFiles = null) {
  const readFile = async (rel) => tree[rel] ?? null;
  const files = Object.keys(tree);
  const graph = await loadImportGraph({ files, readFile });
  const scanFiles = targetFiles ?? files.filter((f) => /\.(go|py|rs)$/.test(f));
  return collectEdges({ graph, files: scanFiles, readFile });
}

test("Go: extracts single and block imports and resolves against go.mod", async () => {
  const { edges, incomplete } = await scanPolyglot({
    "go.mod": "module github.com/acme/app\n\ngo 1.22\n",
    "cmd/server/main.go": [
      "package main",
      "",
      'import "fmt"',
      "import (",
      '  "net/http"',
      '  auth "github.com/acme/app/internal/auth"',
      '  _ "github.com/acme/app/internal/initpkg"',
      '  // "github.com/acme/app/internal/commented"',
      '  "github.com/acme/app/internal/missing"',
      ")",
    ].join("\n"),
    "internal/auth/auth.go": "package auth\n",
    "internal/auth/auth_test.go": "package auth\n",
    "internal/initpkg/setup.go": "package initpkg\n",
  });

  assert.deepEqual(edges, [
    { from: "cmd/server/main.go", to: "internal/auth/auth.go", kind: "static", line: 6 },
    { from: "cmd/server/main.go", to: "internal/initpkg/setup.go", kind: "static", line: 7 },
  ]);
  assert.equal(incomplete.length, 1);
  assert.equal(incomplete[0].kind, "unresolved");
  assert.equal(incomplete[0].file, "cmd/server/main.go");
  assert.equal(incomplete[0].line, 9);
});

test("Python: extracts import and from-import statements (relative, absolute, multiline)", async () => {
  const { edges, incomplete } = await scanPolyglot({
    "pkg/__init__.py": "",
    "pkg/app.py": [
      '"""',
      "import not_real",
      '"""',
      "import os, json as j",
      "import pkg.util",
      "from . import sibling",
      "from .sub.worker import (",
      "    run,",
      "    stop,",
      ")",
      "# from .commented import x",
      "from .missing import nope",
    ].join("\n"),
    "pkg/util.py": "",
    "pkg/sibling.py": "",
    "pkg/sub/__init__.py": "",
    "pkg/sub/worker.py": "from ..util import helper\n",
  });

  assert.deepEqual(edges, [
    { from: "pkg/app.py", to: "pkg/util.py", kind: "static", line: 5 },
    { from: "pkg/app.py", to: "pkg/sibling.py", kind: "static", line: 6 },
    { from: "pkg/app.py", to: "pkg/sub/worker.py", kind: "static", line: 7 },
    { from: "pkg/sub/worker.py", to: "pkg/util.py", kind: "static", line: 1 },
  ]);
  assert.equal(incomplete.length, 1);
  assert.equal(incomplete[0].kind, "unresolved");
  assert.equal(incomplete[0].file, "pkg/app.py");
  assert.equal(incomplete[0].line, 12);
});

test("Rust: extracts mod declarations and use crate/super/self statements", async () => {
  const { edges, incomplete } = await scanPolyglot({
    "Cargo.toml": '[package]\nname = "demo"\n',
    "src/lib.rs": [
      "pub mod auth;",
      "mod util;",
      "mod inline_mod { pub fn x() {} }",
      "use std::collections::HashMap;",
      "use crate::auth::{login, session::Token};",
      "/* use crate::commented::Nope; */",
      "use crate::missing::Thing;",
    ].join("\n"),
    "src/auth/mod.rs": ["pub mod session;", "use super::util::helper;"].join("\n"),
    "src/auth/session.rs": "use crate::util;\n",
    "src/util.rs": "",
  });

  assert.deepEqual(edges, [
    { from: "src/auth/mod.rs", to: "src/auth/session.rs", kind: "static", line: 1 },
    { from: "src/auth/mod.rs", to: "src/util.rs", kind: "static", line: 2 },
    { from: "src/auth/session.rs", to: "src/util.rs", kind: "static", line: 1 },
    { from: "src/lib.rs", to: "src/auth/mod.rs", kind: "static", line: 1 },
    { from: "src/lib.rs", to: "src/util.rs", kind: "static", line: 2 },
    { from: "src/lib.rs", to: "src/auth/mod.rs", kind: "static", line: 5 },
    { from: "src/lib.rs", to: "src/auth/session.rs", kind: "static", line: 5 },
  ]);
  assert.equal(incomplete.length, 1);
  assert.equal(incomplete[0].kind, "unresolved");
  assert.equal(incomplete[0].file, "src/lib.rs");
  assert.equal(incomplete[0].line, 7);
});

test("findCycles detects cycles across polyglot edges", async () => {
  const { edges } = await scanPolyglot({
    "pkg/a.py": "from .b import x\n",
    "pkg/b.py": "from .a import y\n",
  });
  assert.deepEqual(findCycles(edges), [["pkg/a.py", "pkg/b.py", "pkg/a.py"]]);
});
