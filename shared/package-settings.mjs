// package-settings.mjs — unified configuration for pi-extensions.
//
// Reads user settings from <agent-dir>/pi-extensions.json and project settings
// from <cwd>/.pi/pi-extensions.json (only when ctx.isProjectTrusted() is true).
// Precedence: defaults < user file < trusted project file < deprecated env var.
// Secrets never belong here; keep API keys in env vars or lore's key file.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { flagOff, positiveInteger, positiveNumber } from "./env-flag.mjs";

import { SCHEMA_URL, SETTINGS_FILENAME, SETTINGS_SCHEMA } from "./package-settings-schema.mjs";

export { SCHEMA_URL, SETTINGS_FILENAME, SETTINGS_SCHEMA };

const ON = new Set(["1", "true", "on", "yes"]);
const emittedDeprecations = new Set();

/** Standardized opt-in flag parser: only 1/true/on/yes turn a feature on. */
export function flagOn(value) {
  return ON.has(
    String(value ?? "")
      .trim()
      .toLowerCase(),
  );
}

/** Fail-closed trust check: only an explicit `true` from ctx.isProjectTrusted() grants trust. */
export function isProjectTrusted(ctx) {
  if (typeof ctx?.isProjectTrusted !== "function") return false;
  try {
    return ctx.isProjectTrusted() === true;
  } catch {
    return false;
  }
}

function expandTilde(value) {
  if (value === "~") return os.homedir();
  return /^~[\\/]/.test(value) ? path.join(os.homedir(), value.slice(2)) : value;
}

/** User settings path: <agent-dir>/pi-extensions.json, honouring PI_CODING_AGENT_DIR. */
export function userSettingsPath(env = process.env) {
  const override =
    typeof env?.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  const agentDir = override ? expandTilde(override) : path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, SETTINGS_FILENAME);
}

/** Project settings path: <cwd>/.pi/pi-extensions.json (never .pi/extensions.json). */
export function projectSettingsPath(cwd = process.cwd()) {
  return path.join(cwd, ".pi", SETTINGS_FILENAME);
}

function settingsError(keyPath, source, expected) {
  const err = new Error(`Invalid setting ${keyPath} (${source}): ${expected}`);
  err.code = "PI_EXTENSIONS_SETTINGS_ERROR";
  err.key = keyPath;
  err.source = source;
  return err;
}

function normalizeHttpUrl(raw, keyPath, source) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw settingsError(
      keyPath,
      source,
      `expected a valid http or https URL, got ${JSON.stringify(raw)}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw settingsError(keyPath, source, "must use http or https");
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/+$/, "");
}

function validateJsonValue(section, key, spec, raw, source) {
  const keyPath = `${section}.${key}`;
  if (raw === null) {
    if (spec.nullable) return null;
    throw settingsError(keyPath, source, `null is not allowed (expected ${spec.type})`);
  }
  switch (spec.type) {
    case "boolean": {
      if (typeof raw !== "boolean") {
        throw settingsError(keyPath, source, `expected boolean, got ${typeof raw}`);
      }
      return raw;
    }
    case "integer":
    case "number": {
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        throw settingsError(keyPath, source, `expected finite ${spec.type}`);
      }
      if (spec.type === "integer" && !Number.isInteger(raw)) {
        throw settingsError(keyPath, source, `expected integer, got ${raw}`);
      }
      if (spec.min !== undefined && raw < spec.min) {
        throw settingsError(keyPath, source, `expected >= ${spec.min}, got ${raw}`);
      }
      if (spec.exclusiveMin !== undefined && raw <= spec.exclusiveMin) {
        throw settingsError(keyPath, source, `expected > ${spec.exclusiveMin}, got ${raw}`);
      }
      if (spec.max !== undefined && raw > spec.max) {
        throw settingsError(keyPath, source, `expected <= ${spec.max}, got ${raw}`);
      }
      return raw;
    }
    case "string": {
      if (typeof raw !== "string") {
        throw settingsError(keyPath, source, `expected string, got ${typeof raw}`);
      }
      return raw;
    }
    case "enum": {
      if (typeof raw !== "string" || !spec.values.includes(raw)) {
        throw settingsError(
          keyPath,
          source,
          `expected one of ${spec.values.join(", ")}, got ${JSON.stringify(raw)}`,
        );
      }
      return raw;
    }
    case "url": {
      if (typeof raw !== "string") {
        throw settingsError(keyPath, source, `expected http/https URL string, got ${typeof raw}`);
      }
      const trimmed = raw.trim();
      if (!trimmed) {
        if (spec.allowEmpty) return "";
        if (spec.nullable) return null;
        throw settingsError(keyPath, source, "expected a non-empty http or https URL");
      }
      return normalizeHttpUrl(trimmed, keyPath, source);
    }
    case "stringArray": {
      if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
        throw settingsError(keyPath, source, "expected an array of strings");
      }
      return raw.map((item) => item.trim()).filter(Boolean);
    }
    case "stringRecord": {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw settingsError(keyPath, source, "expected an object mapping header names to strings");
      }
      const out = {};
      for (const [header, val] of Object.entries(raw)) {
        if (typeof val !== "string") {
          throw settingsError(`${keyPath}.${header}`, source, `expected string, got ${typeof val}`);
        }
        out[header] = val;
      }
      return out;
    }
    default:
      throw settingsError(keyPath, source, `unsupported schema type ${spec.type}`);
  }
}

function readSettingsFile(filePath, sourceLabel) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw settingsError(
      filePath,
      sourceLabel,
      `could not read file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw settingsError(
      filePath,
      sourceLabel,
      `invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw settingsError(filePath, sourceLabel, "top-level value must be a JSON object");
  }
  for (const key of Object.keys(parsed)) {
    if (key !== "$schema" && !Object.hasOwn(SETTINGS_SCHEMA, key)) {
      throw settingsError(
        key,
        sourceLabel,
        `unknown top-level settings section ${JSON.stringify(key)}`,
      );
    }
  }
  return parsed;
}

function applySectionFromFile(section, sectionSpec, fileObj, sourceLabel, values, sources) {
  if (!fileObj || !Object.hasOwn(fileObj, section)) return;
  const rawSection = fileObj[section];
  if (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection)) {
    throw settingsError(section, sourceLabel, "section must be a JSON object");
  }
  for (const [key, rawValue] of Object.entries(rawSection)) {
    const spec = Object.hasOwn(sectionSpec.properties, key)
      ? sectionSpec.properties[key]
      : undefined;
    if (!spec) {
      throw settingsError(`${section}.${key}`, sourceLabel, `unknown setting key in ${section}`);
    }
    const validated = validateJsonValue(section, key, spec, rawValue, sourceLabel);
    if (spec.type === "stringRecord") {
      values[key] = { ...values[key], ...validated };
    } else {
      values[key] = validated;
    }
    sources[key] = sourceLabel;
  }
}

function parseEnvOverride(section, key, spec, rawEnv, currentValue) {
  const keyPath = `${section}.${key}`;
  const source = `env:${spec.env}`;
  switch (spec.type) {
    case "boolean": {
      if (spec.booleanStyle === "opt-in") {
        return { matched: true, value: flagOn(rawEnv) };
      }
      // Opt-out flags preserve typo-safe flagOff semantics: only 0/false/off/no disable.
      return { matched: true, value: !flagOff(rawEnv) };
    }
    case "integer": {
      if (spec.floorEnv) {
        const n = positiveNumber(rawEnv, undefined);
        if (n === undefined) return { matched: false };
        return { matched: true, value: Math.max(spec.min ?? 1, Math.floor(n)) };
      }
      const parsed = positiveInteger(rawEnv, undefined);
      if (parsed === undefined) return { matched: false };
      if (spec.min !== undefined && parsed < spec.min) return { matched: false };
      if (spec.max !== undefined && parsed > spec.max) return { matched: false };
      return { matched: true, value: parsed };
    }
    case "number": {
      const cleaned =
        spec.stripDollar && typeof rawEnv === "string"
          ? rawEnv.trim().replace(/^\$\s*/, "")
          : rawEnv;
      const parsed = positiveNumber(cleaned, undefined);
      if (parsed === undefined) return { matched: false };
      if (spec.clampEnv) {
        const min = spec.min ?? 0;
        const max = spec.max ?? Number.POSITIVE_INFINITY;
        return { matched: true, value: Math.min(max, Math.max(min, parsed)) };
      }
      if (spec.min !== undefined && parsed < spec.min) return { matched: false };
      if (spec.max !== undefined && parsed > spec.max) return { matched: false };
      return { matched: true, value: parsed };
    }
    case "enum": {
      const normalized = String(rawEnv).trim().toLowerCase();
      if (spec.envOffMeans && flagOff(normalized)) {
        return { matched: true, value: spec.envOffMeans };
      }
      if (spec.values.includes(normalized)) {
        return { matched: true, value: normalized };
      }
      return { matched: false, value: currentValue };
    }
    case "string": {
      const trimmed = String(rawEnv).trim();
      if (!trimmed) return { matched: false };
      return { matched: true, value: trimmed };
    }
    case "url": {
      const trimmed = String(rawEnv).trim();
      if (!trimmed) return { matched: false };
      if (spec.failClosedEnv) {
        return { matched: true, value: normalizeHttpUrl(trimmed, keyPath, source) };
      }
      return { matched: true, value: trimmed };
    }
    case "stringArray": {
      const items = String(rawEnv)
        .split(/[,:]/)
        .map((entry) => entry.trim())
        .filter(Boolean);
      return items.length ? { matched: true, value: items } : { matched: false };
    }
    default:
      return { matched: false };
  }
}

function recordDeprecation(envName, section, key, onDeprecation, warnings) {
  const message = `${envName} is deprecated; configure "${section}.${key}" in ${SETTINGS_FILENAME} instead.`;
  warnings.push(message);
  if (typeof onDeprecation === "function") {
    onDeprecation(message, { env: envName, key: `${section}.${key}` });
    return;
  }
  // Emit at most once per env var per process when no custom listener is provided.
  if (!emittedDeprecations.has(envName)) {
    emittedDeprecations.add(envName);
  }
}

function defaultClone(value) {
  if (Array.isArray(value)) return [...value];
  if (value && typeof value === "object") return { ...value };
  return value;
}

/**
 * Resolve one package section with source attribution and deprecation warnings.
 * Precedence: defaults < user pi-extensions.json < trusted project .pi/pi-extensions.json < env.
 */
export function resolvePackageSettings(
  section,
  { env = process.env, cwd, ctx, projectTrusted, userPath, projectPath, onDeprecation } = {},
) {
  const sectionSpec = SETTINGS_SCHEMA[section];
  if (!sectionSpec) {
    throw new Error(`Unknown settings section: ${section}`);
  }

  const values = {};
  const sources = {};
  const warnings = [];
  for (const [key, spec] of Object.entries(sectionSpec.properties)) {
    values[key] = defaultClone(spec.default);
    sources[key] = "default";
  }

  const resolvedUserPath = userPath ?? userSettingsPath(env);
  const userFile = readSettingsFile(resolvedUserPath, "user");
  applySectionFromFile(section, sectionSpec, userFile, "user", values, sources);

  const trusted = typeof projectTrusted === "boolean" ? projectTrusted : isProjectTrusted(ctx);
  if (trusted) {
    const resolvedProjectPath =
      projectPath ?? projectSettingsPath(cwd ?? ctx?.cwd ?? process.cwd());
    const projectFile = readSettingsFile(resolvedProjectPath, "project");
    applySectionFromFile(section, sectionSpec, projectFile, "project", values, sources);
  }

  if (env && typeof env === "object") {
    for (const [key, spec] of Object.entries(sectionSpec.properties)) {
      if (!spec.env) continue;
      const rawEnv = env[spec.env];
      if (rawEnv === undefined || rawEnv === null || String(rawEnv).trim() === "") continue;
      const parsed = parseEnvOverride(section, key, spec, rawEnv, values[key]);
      if (parsed.matched) {
        values[key] = parsed.value;
        sources[key] = `env:${spec.env}`;
        recordDeprecation(spec.env, section, key, onDeprecation, warnings);
      }
    }
  }

  return { values, sources, warnings };
}

/** Resolve one package section and return only its effective values. */
export function loadPackageSettings(section, options = {}) {
  return resolvePackageSettings(section, options).values;
}

function propertyToJsonSchema(spec) {
  const out = { description: spec.description };
  const nullableType = (base) => (spec.nullable ? [base, "null"] : base);

  switch (spec.type) {
    case "boolean":
      out.type = nullableType("boolean");
      break;
    case "integer":
      out.type = nullableType("integer");
      if (spec.min !== undefined) out.minimum = spec.min;
      if (spec.max !== undefined) out.maximum = spec.max;
      break;
    case "number":
      out.type = nullableType("number");
      if (spec.min !== undefined) out.minimum = spec.min;
      if (spec.exclusiveMin !== undefined) out.exclusiveMinimum = spec.exclusiveMin;
      if (spec.max !== undefined) out.maximum = spec.max;
      break;
    case "string":
      out.type = nullableType("string");
      break;
    case "enum":
      out.type = nullableType("string");
      out.enum = spec.nullable ? [...spec.values, null] : [...spec.values];
      break;
    case "url":
      out.type = nullableType("string");
      if (!spec.allowEmpty) out.format = "uri";
      break;
    case "stringArray":
      out.type = "array";
      out.items = { type: "string" };
      break;
    case "stringRecord":
      out.type = "object";
      out.additionalProperties = { type: "string" };
      break;
    default:
      break;
  }

  if (spec.default !== undefined) {
    out.default = defaultClone(spec.default);
  }
  return out;
}

/** Build the Draft 2020-12 JSON Schema for pi-extensions.json from SETTINGS_SCHEMA. */
export function buildJsonSchema() {
  const properties = {
    $schema: {
      type: "string",
      description: "JSON Schema URL for editor validation and autocomplete.",
      default: SCHEMA_URL,
    },
  };

  for (const [section, sectionSpec] of Object.entries(SETTINGS_SCHEMA)) {
    const sectionProps = {};
    for (const [key, spec] of Object.entries(sectionSpec.properties)) {
      sectionProps[key] = propertyToJsonSchema(spec);
    }
    properties[section] = {
      type: "object",
      description: sectionSpec.description,
      additionalProperties: false,
      properties: sectionProps,
    };
  }

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: SCHEMA_URL,
    title: "pi-extensions settings",
    description:
      "User (<agent-dir>/pi-extensions.json) and trusted project (<cwd>/.pi/pi-extensions.json) configuration for matt-riley/pi-extensions. Keep API keys in environment variables.",
    type: "object",
    additionalProperties: false,
    properties,
  };
}
