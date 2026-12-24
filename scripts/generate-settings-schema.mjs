#!/usr/bin/env node
// generate-settings-schema.mjs — emit or drift-check schemas/settings.schema.json.
//
// Usage:
//   node scripts/generate-settings-schema.mjs          # write schemas/settings.schema.json
//   node scripts/generate-settings-schema.mjs --check  # exit 1 if committed schema drifted

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildJsonSchema } from "../shared/package-settings.mjs";

const DEFAULT_OUTPUT = path.resolve(import.meta.dirname, "..", "schemas", "settings.schema.json");

/** Render the canonical JSON Schema string with trailing newline. */
export function renderSettingsSchema() {
  return `${JSON.stringify(buildJsonSchema(), null, 2)}\n`;
}

/** Write or verify the schema file. Returns { ok, message }. */
export function syncSettingsSchema({ outputPath = DEFAULT_OUTPUT, check = false } = {}) {
  const expected = renderSettingsSchema();
  if (check) {
    let actual = "";
    try {
      actual = readFileSync(outputPath, "utf8");
    } catch {
      return {
        ok: false,
        message: `${outputPath} is missing — run "npm run schema:generate" to create it`,
      };
    }
    if (actual !== expected) {
      return {
        ok: false,
        message: `${outputPath} is out of date — run "npm run schema:generate" and commit the update`,
      };
    }
    return { ok: true, message: `${outputPath} matches SETTINGS_SCHEMA` };
  }
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, expected, "utf8");
  return { ok: true, message: `wrote ${outputPath}` };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const check = process.argv.includes("--check");
  const result = syncSettingsSchema({ check });
  if (result.ok) {
    console.log(result.message);
  } else {
    console.error(result.message);
    process.exitCode = 1;
  }
}
