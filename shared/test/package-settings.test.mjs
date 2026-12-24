import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  SCHEMA_URL,
  SETTINGS_FILENAME,
  SETTINGS_SCHEMA,
  buildJsonSchema,
  flagOn,
  isProjectTrusted,
  loadPackageSettings,
  projectSettingsPath,
  resolvePackageSettings,
  userSettingsPath,
} from "../package-settings.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "pi-ext-settings-"));
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

describe("package-settings path and trust helpers", () => {
  it("uses pi-extensions.json under the agent dir and honours PI_CODING_AGENT_DIR", () => {
    assert.equal(SETTINGS_FILENAME, "pi-extensions.json");
    assert.equal(
      userSettingsPath({}),
      path.join(os.homedir(), ".pi", "agent", "pi-extensions.json"),
    );
    assert.equal(
      userSettingsPath({ PI_CODING_AGENT_DIR: "/custom/agent" }),
      path.join("/custom/agent", "pi-extensions.json"),
    );
    assert.equal(
      userSettingsPath({ PI_CODING_AGENT_DIR: "~/my-pi" }),
      path.join(os.homedir(), "my-pi", "pi-extensions.json"),
    );
  });

  it("places project settings at <cwd>/.pi/pi-extensions.json, never .pi/extensions.json", () => {
    assert.equal(
      projectSettingsPath("/repo/app"),
      path.join("/repo/app", ".pi", "pi-extensions.json"),
    );
  });

  it("fails closed on project trust checks", () => {
    assert.equal(isProjectTrusted(undefined), false);
    assert.equal(isProjectTrusted({}), false);
    assert.equal(isProjectTrusted({ isProjectTrusted: () => false }), false);
    assert.equal(isProjectTrusted({ isProjectTrusted: () => "yes" }), false);
    assert.equal(
      isProjectTrusted({
        isProjectTrusted: () => {
          throw new Error("boom");
        },
      }),
      false,
    );
    assert.equal(isProjectTrusted({ isProjectTrusted: () => true }), true);
  });

  it("standardises opt-in boolean parsing with flagOn", () => {
    for (const yes of ["1", "true", "TRUE", " on ", "yes", "Yes"]) {
      assert.equal(flagOn(yes), true, `expected ${yes} to be on`);
    }
    for (const no of [undefined, null, "", "0", "false", "off", "no", "maybe", "2"]) {
      assert.equal(flagOn(no), false, `expected ${String(no)} to be off`);
    }
  });
});

describe("loadPackageSettings precedence and trust boundary", () => {
  it("applies defaults < user < trusted project < deprecated env override", () => {
    const dir = makeTempDir();
    try {
      const userPath = path.join(dir, "agent", "pi-extensions.json");
      const cwd = path.join(dir, "repo");
      const projectPath = projectSettingsPath(cwd);

      writeJson(userPath, {
        quality: {
          breakpoint: true,
          breakpointThreshold: 0.6,
          breakpointCooldown: 5,
        },
      });
      writeJson(projectPath, {
        quality: {
          breakpointThreshold: 0.7,
        },
      });

      const warnings = [];
      const resolved = resolvePackageSettings("quality", {
        userPath,
        cwd,
        ctx: { isProjectTrusted: () => true },
        env: { PI_QUALITY_BREAKPOINT_COOLDOWN: "2" },
        onDeprecation: (msg) => warnings.push(msg),
      });

      assert.deepEqual(resolved.values, {
        breakpoint: true,
        breakpointThreshold: 0.7,
        breakpointCooldown: 2,
      });
      assert.deepEqual(resolved.sources, {
        breakpoint: "user",
        breakpointThreshold: "project",
        breakpointCooldown: "env:PI_QUALITY_BREAKPOINT_COOLDOWN",
      });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /PI_QUALITY_BREAKPOINT_COOLDOWN/);
      assert.match(warnings[0], /quality\.breakpointCooldown/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores project pi-extensions.json when the folder is untrusted or trust is unknown", () => {
    const dir = makeTempDir();
    try {
      const userPath = path.join(dir, "agent", "pi-extensions.json");
      const cwd = path.join(dir, "untrusted-repo");
      writeJson(userPath, { footer: { meter: false } });
      writeJson(projectSettingsPath(cwd), { footer: { meter: true } });

      const fromUntrusted = loadPackageSettings("footer", {
        userPath,
        cwd,
        ctx: { isProjectTrusted: () => false },
        env: {},
      });
      assert.equal(fromUntrusted.meter, false);

      const fromMissingCtx = loadPackageSettings("footer", {
        userPath,
        cwd,
        env: {},
      });
      assert.equal(fromMissingCtx.meter, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves typo-safe flagOff for default-on env flags and uses flagOn for opt-in flags", () => {
    const dir = makeTempDir();
    try {
      const userPath = path.join(dir, "missing.json");
      const deslopTypo = loadPackageSettings("deslop", {
        userPath,
        env: { PI_DESLOP: "offline" },
        onDeprecation: () => {},
      });
      assert.equal(deslopTypo.enabled, true);

      const deslopOff = loadPackageSettings("deslop", {
        userPath,
        env: { PI_DESLOP: "off" },
        onDeprecation: () => {},
      });
      assert.equal(deslopOff.enabled, false);

      const footerYes = loadPackageSettings("footer", {
        userPath,
        env: { PI_FOOTER_METER: "yes" },
        onDeprecation: () => {},
      });
      assert.equal(footerYes.meter, true);

      const qualityTrue = loadPackageSettings("quality", {
        userPath,
        env: { PI_QUALITY_BREAKPOINT: "true" },
        onDeprecation: () => {},
      });
      assert.equal(qualityTrue.breakpoint, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("validation and fail-closed error reporting", () => {
  it("throws a structured error on invalid JSON in a settings file", () => {
    const dir = makeTempDir();
    try {
      const userPath = path.join(dir, "pi-extensions.json");
      writeJson(userPath, "{ bad json");
      assert.throws(
        () => loadPackageSettings("footer", { userPath, env: {} }),
        (err) => /user/i.test(err.message) && /pi-extensions\.json/.test(err.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects unknown top-level keys in user and project pi-extensions.json while allowing $schema", () => {
    const dir = makeTempDir();
    try {
      const userPath = path.join(dir, "agent", "pi-extensions.json");
      const cwd = path.join(dir, "repo");
      const projectPath = projectSettingsPath(cwd);

      // $schema at root is allowed
      writeJson(userPath, {
        $schema: SCHEMA_URL,
        footer: { meter: true },
      });
      assert.equal(loadPackageSettings("footer", { userPath, env: {} }).meter, true);

      // Typo in top-level section name in user file fails closed even when reading another section
      writeJson(userPath, {
        $schema: SCHEMA_URL,
        guardrails: { enabled: false },
      });
      assert.throws(
        () => loadPackageSettings("guardrail", { userPath, env: {} }),
        (err) => /guardrails/.test(err.message) && /user/i.test(err.message),
      );

      // Typo in top-level section name in trusted project file also fails closed
      writeJson(userPath, { $schema: SCHEMA_URL });
      writeJson(projectPath, { routers: { enabled: false } });
      assert.throws(
        () =>
          loadPackageSettings("router", {
            userPath,
            cwd,
            ctx: { isProjectTrusted: () => true },
            env: {},
          }),
        (err) => /routers/.test(err.message) && /project/i.test(err.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects inherited Object.prototype keys like constructor at top level and inside a section", () => {
    const dir = makeTempDir();
    try {
      const userPath = path.join(dir, "pi-extensions.json");
      writeJson(userPath, { constructor: {} });
      assert.throws(
        () => loadPackageSettings("footer", { userPath, env: {} }),
        (err) => /constructor/.test(err.message) && /user/i.test(err.message),
      );

      writeJson(userPath, { footer: { toString: true } });
      assert.throws(
        () => loadPackageSettings("footer", { userPath, env: {} }),
        (err) => /footer\.toString/.test(err.message) && /user/i.test(err.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects unknown keys inside a package section", () => {
    const dir = makeTempDir();
    try {
      const userPath = path.join(dir, "pi-extensions.json");
      writeJson(userPath, { footer: { meterr: true } });
      assert.throws(
        () => loadPackageSettings("footer", { userPath, env: {} }),
        (err) => /footer\.meterr/.test(err.message) && /user/i.test(err.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid types, enums, ranges, and URLs with key and source", () => {
    const dir = makeTempDir();
    try {
      const userPath = path.join(dir, "pi-extensions.json");
      writeJson(userPath, { typesafe: { baseUrl: "ftp://bad.example" } });
      assert.throws(
        () => loadPackageSettings("typesafe", { userPath, env: {} }),
        (err) => /typesafe\.baseUrl/.test(err.message) && /http/i.test(err.message),
      );

      writeJson(userPath, { decisionRows: { mode: "verbose" } });
      assert.throws(
        () => loadPackageSettings("decisionRows", { userPath, env: {} }),
        (err) => /decisionRows\.mode/.test(err.message) && /changes/.test(err.message),
      );

      writeJson(userPath, { guardrail: { timeoutMs: -5 } });
      assert.throws(
        () => loadPackageSettings("guardrail", { userPath, env: {} }),
        (err) => /guardrail\.timeoutMs/.test(err.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid TYPESAFE_BASE_URL from env (fail-closed)", () => {
    const dir = makeTempDir();
    try {
      const userPath = path.join(dir, "missing.json");
      assert.throws(
        () =>
          loadPackageSettings("typesafe", {
            userPath,
            env: { TYPESAFE_BASE_URL: "not-a-url" },
            onDeprecation: () => {},
          }),
        (err) => /TYPESAFE_BASE_URL/.test(err.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildJsonSchema", () => {
  it("generates a strict Draft 2020-12 schema with hosted $id and no secret fields", () => {
    const schema = buildJsonSchema();
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(schema.$id, SCHEMA_URL);
    assert.equal(SCHEMA_URL, "https://pi-extensions.mattriley.tools/schemas/settings.schema.json");
    assert.equal(schema.additionalProperties, false);
    assert.ok(schema.properties.$schema);

    for (const [section, sectionSchema] of Object.entries(schema.properties)) {
      if (section === "$schema") continue;
      for (const propName of Object.keys(sectionSchema.properties)) {
        assert.doesNotMatch(
          propName,
          /api.?key|secret|password/i,
          `${section}.${propName} must not store secrets`,
        );
      }
    }

    for (const section of Object.keys(SETTINGS_SCHEMA)) {
      const sectionSchema = schema.properties[section];
      assert.ok(sectionSchema, `missing section ${section} in generated schema`);
      assert.equal(
        sectionSchema.additionalProperties,
        false,
        `${section} must disallow unknown keys`,
      );
    }
  });
});
