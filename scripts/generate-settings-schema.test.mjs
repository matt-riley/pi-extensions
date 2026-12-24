import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { renderSettingsSchema, syncSettingsSchema } from "./generate-settings-schema.mjs";

describe("generate-settings-schema", () => {
  it("writes the schema and passes --check, then fails --check on drift", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pi-schema-test-"));
    const out = path.join(dir, "schemas", "settings.schema.json");
    try {
      const missing = syncSettingsSchema({ outputPath: out, check: true });
      assert.equal(missing.ok, false);
      assert.match(missing.message, /missing/);

      const written = syncSettingsSchema({ outputPath: out, check: false });
      assert.equal(written.ok, true);
      assert.equal(readFileSync(out, "utf8"), renderSettingsSchema());

      const clean = syncSettingsSchema({ outputPath: out, check: true });
      assert.equal(clean.ok, true);

      writeFileSync(out, "{}\n", "utf8");
      const drifted = syncSettingsSchema({ outputPath: out, check: true });
      assert.equal(drifted.ok, false);
      assert.match(drifted.message, /out of date/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
