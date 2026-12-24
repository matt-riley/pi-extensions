// systemone-config.mjs — where the endpoint and key come from, and the defaults
// both transports share. One of five files split from systemone.mjs; the request
// contract lives in systemone-request.mjs.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { loadPackageSettings } from "./package-settings.mjs";
import { sessionStore } from "./systemone-session.mjs";

const DEFAULT_BASE_URL = "https://api.typesafe.ai/v1";

// Pin requests separately from TUNED_MODEL: changing the default does not
// recalibrate thresholds or invalidate their drift warning.
export const DEFAULT_MODEL = "jev-1.16.0";

const DEFAULT_TIMEOUT_MS = 30000;

function normalizeBaseUrl(value) {
  const raw = String(value ?? "").trim() || DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`TYPESAFE_BASE_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("TYPESAFE_BASE_URL must use http or https");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

/**
 * Candidate lore config paths, mirroring lore's own resolver
 * (lib/core/lore-paths.mjs): LORE_CONFIG, then LORE_HOME or
 * XDG_CONFIG_HOME/lore, with the legacy ~/.copilot fallback kept for installs
 * that have not been migrated.
 */
function loreConfigPaths(env) {
  const explicitConfig = typeof env?.LORE_CONFIG === "string" ? env.LORE_CONFIG.trim() : "";
  if (explicitConfig) {
    // An explicit override means that file, exactly as lore treats it: no
    // silent fallback that could authenticate with something else.
    return [explicitConfig];
  }
  const home = typeof env?.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : homedir();
  const copilotHome =
    typeof env?.LORE_COPILOT_HOME === "string" && env.LORE_COPILOT_HOME.trim()
      ? env.LORE_COPILOT_HOME.trim()
      : join(home, ".copilot");
  const xdgHome = typeof env?.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : "";
  const configHome = xdgHome && isAbsolute(xdgHome) ? xdgHome : join(home, ".config");
  const explicitHome = typeof env?.LORE_HOME === "string" ? env.LORE_HOME.trim() : "";
  const preferredHome = explicitHome || join(configHome, "lore");
  const preferredConfig = join(preferredHome, "lore.json");
  // lore only reads the pre-migration home while nothing has been migrated, so
  // a stale legacy key cannot shadow the current config.
  const legacy = !explicitHome && !existsSync(preferredConfig);
  return legacy ? [preferredConfig, join(copilotHome, "lore.json")] : [preferredConfig];
}

/**
 * Last-resort key source: the lore config. Returns the paths checked and any
 * parse failure so the caller can say what it looked at instead of blaming the
 * environment for a config typo.
 */
function apiKeySources(env) {
  const checked = loreConfigPaths(env);
  let parseError = null;
  for (const configPath of checked) {
    let raw;
    try {
      raw = readFileSync(configPath, "utf8");
    } catch {
      continue; // absent or unreadable: keep looking
    }
    try {
      const key = JSON.parse(raw)?.typesafe?.apiKey;
      if (typeof key === "string" && key.trim()) {
        return { key: key.trim(), checked, parseError };
      }
    } catch (error) {
      parseError = `${configPath}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return { key: "", checked, parseError };
}

/**
 * The shared TypeSafe key, in precedence order: TYPESAFE_API_KEY, then
 * LORE_TYPESAFE_API_KEY, then the lore config file. Never throws.
 */
export function resolveApiKey(env = process.env) {
  const primaryKey = typeof env?.TYPESAFE_API_KEY === "string" ? env.TYPESAFE_API_KEY.trim() : "";
  const loreKey =
    typeof env?.LORE_TYPESAFE_API_KEY === "string" ? env.LORE_TYPESAFE_API_KEY.trim() : "";
  return primaryKey || loreKey || apiKeySources(env).key;
}

/** Resolve runtime configuration from pi-extensions.json with deprecated env overrides. */
export function resolveConfig(env = process.env, options = {}) {
  const rawEnvBaseUrl =
    typeof env?.TYPESAFE_BASE_URL === "string" ? env.TYPESAFE_BASE_URL.trim() : "";
  if (rawEnvBaseUrl) {
    // Keep exact legacy TYPESAFE_BASE_URL error messages when set via env.
    normalizeBaseUrl(rawEnvBaseUrl);
  }
  const ctx = options.ctx ?? sessionStore()?.ctx;
  const settings = loadPackageSettings("typesafe", { ...options, env, ctx });
  const baseUrl = normalizeBaseUrl(rawEnvBaseUrl || settings.baseUrl);
  return {
    apiKey: resolveApiKey(env),
    baseUrl,
    model: settings.model || DEFAULT_MODEL,
    timeoutMs: settings.timeoutMs || DEFAULT_TIMEOUT_MS,
  };
}

export function missingKeyError(env) {
  const sources = apiKeySources(env);
  const detail = sources.parseError ? ` (unreadable config: ${sources.parseError})` : "";
  return new Error(
    `TYPESAFE_API_KEY is not set. Set it in the environment or as typesafe.apiKey in ${sources.checked.join(" or ")}${detail}.`,
  );
}

/** An explicit base URL (proxy, smoke fixture). Unset keeps the catalog host. */
export function configuredBaseUrl(env, config) {
  const raw = typeof env?.TYPESAFE_BASE_URL === "string" ? env.TYPESAFE_BASE_URL.trim() : "";
  if (raw) return config.baseUrl;
  return config?.baseUrl && config.baseUrl !== DEFAULT_BASE_URL ? config.baseUrl : null;
}
