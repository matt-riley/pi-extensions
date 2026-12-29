import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { GOALS_SCHEMA_URL } from "../shared/goals-schema.mjs";
import { renderGoalsSchema, syncGoalsSchema } from "./generate-goals-schema.mjs";

describe("generate-goals-schema", () => {
  it("writes the schema and passes --check, then fails --check on drift", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pi-goals-schema-test-"));
    const out = path.join(dir, "schemas", "goals.schema.json");
    try {
      const missing = syncGoalsSchema({ outputPath: out, check: true });
      assert.equal(missing.ok, false);
      assert.match(missing.message, /missing/);

      const written = syncGoalsSchema({ outputPath: out, check: false });
      assert.equal(written.ok, true);
      const rendered = renderGoalsSchema();
      assert.equal(readFileSync(out, "utf8"), rendered);

      const parsed = JSON.parse(rendered);
      assert.equal(parsed.$schema, "https://json-schema.org/draft/2020-12/schema");
      assert.equal(parsed.$id, GOALS_SCHEMA_URL);
      assert.equal(parsed.additionalProperties, false);
      assert.equal(parsed.properties.goals.items.additionalProperties, false);
      assert.equal(parsed.properties.goals.items.properties.measure.additionalProperties, false);

      const clean = syncGoalsSchema({ outputPath: out, check: true });
      assert.equal(clean.ok, true);

      writeFileSync(out, "{}\n", "utf8");
      const drifted = syncGoalsSchema({ outputPath: out, check: true });
      assert.equal(drifted.ok, false);
      assert.match(drifted.message, /out of date/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
