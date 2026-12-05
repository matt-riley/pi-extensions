// settings.mjs — webFetch* defaults from settings files.
//
// Sources, in increasing precedence: built-in defaults <
// <agent dir>/settings.json < <cwd>/.pi/settings.json (the agent dir is ~/.pi/agent,
// or PI_CODING_AGENT_DIR when set, as in Pi). The project file is
// applied only when the folder is trusted (Pi 1.8.0's ctx.isProjectTrusted()).
// When trust cannot be determined, the project file is ignored. Prefer Pi's
// already-merged getSettings() when it is available, so this module does not
// open the project file itself. Supports both flat `webFetchDefaultFormat`
// keys and a nested `webFetch: { ... }` object.

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const FORMATS = ["markdown", "html", "text", "json", "raw"];

export const DEFAULT_SETTINGS = {
  defaultFormat: "markdown",
  defaultMaxChars: 60000,
  defaultTimeoutMs: 15000,
  batchConcurrency: 4,
  userAgent: "",
  extraHeaders: {},
  followAlternates: true,
  includeImages: false,
  useGh: true,
  searxngUrl: "",
};

/** `value` truncated and clamped to [min, max]; a non-number gives `fallback`. */
export function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function pickFormat(value) {
  return typeof value === "string" && FORMATS.includes(value) ? value : undefined;
}

// Pulls webFetch* keys out of a settings object (flat or nested).
function pickSettings(raw) {
  if (!raw || typeof raw !== "object") return {};
  const src = {};
  const nested = raw.webFetch;
  if (nested && typeof nested === "object") {
    for (const [k, v] of Object.entries(nested)) src[k] = v;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("webFetch")) src[k.slice("webFetch".length)] = v;
  }
  return src;
}

export function sanitizeSettings(raw) {
  const src = pickSettings(raw);
  const out = {};

  const format = pickFormat(src.DefaultFormat ?? src.defaultFormat);
  if (format) out.defaultFormat = format;

  const maxChars = clampInt(src.DefaultMaxChars ?? src.defaultMaxChars, undefined, 1000, 1_000_000);
  if (maxChars !== undefined) out.defaultMaxChars = maxChars;

  const timeout = clampInt(src.DefaultTimeoutMs ?? src.defaultTimeoutMs, undefined, 1000, 120_000);
  if (timeout !== undefined) out.defaultTimeoutMs = timeout;

  const concurrency = clampInt(src.BatchConcurrency ?? src.batchConcurrency, undefined, 1, 10);
  if (concurrency !== undefined) out.batchConcurrency = concurrency;

  if (typeof (src.UserAgent ?? src.userAgent) === "string")
    out.userAgent = src.UserAgent ?? src.userAgent;

  const extra = src.ExtraHeaders ?? src.extraHeaders;
  if (extra && typeof extra === "object" && !Array.isArray(extra)) {
    const clean = {};
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v === "string" || typeof v === "number") clean[k] = String(v);
    }
    if (Object.keys(clean).length) out.extraHeaders = clean;
  }

  const bool = (key) => {
    const v = src[key];
    if (v === true || v === "true") return true;
    if (v === false || v === "false") return false;
    return undefined;
  };
  const follow = bool("FollowAlternates") ?? bool("followAlternates");
  if (follow !== undefined) out.followAlternates = follow;
  const images = bool("IncludeImages") ?? bool("includeImages");
  if (images !== undefined) out.includeImages = images;
  const gh = bool("UseGh") ?? bool("useGh");
  if (gh !== undefined) out.useGh = gh;

  const searxng = src.SearxngUrl ?? src.searxngUrl;
  if (typeof searxng === "string" && searxng.trim()) out.searxngUrl = searxng.trim();

  return out;
}

async function readJson(filePath) {
  try {
    const text = await readFile(filePath, "utf8");
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function expandTilde(value) {
  if (value === "~") return os.homedir();
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

/** Pi's user settings file: `<agent dir>/settings.json`, where PI_CODING_AGENT_DIR moves the agent dir. */
export function userSettingsPath(env = process.env) {
  const agentDir = env.PI_CODING_AGENT_DIR
    ? expandTilde(env.PI_CODING_AGENT_DIR)
    : path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "settings.json");
}

export async function loadSettings({
  cwd,
  globalPath,
  projectPath,
  projectTrusted = false,
  piSettings,
  env = process.env,
} = {}) {
  if (piSettings && typeof piSettings === "object") {
    return {
      ...DEFAULT_SETTINGS,
      ...sanitizeSettings(piSettings),
    };
  }

  const globalFile = globalPath ?? userSettingsPath(env);
  const globalRaw = await readJson(globalFile);
  // Untrusted and unknown-trust folders must not load a cloned repo's settings.
  let projectRaw = {};
  if (projectTrusted) {
    const projectFile = projectPath ?? path.join(cwd ?? process.cwd(), ".pi", "settings.json");
    projectRaw = await readJson(projectFile);
  }
  return {
    ...DEFAULT_SETTINGS,
    ...sanitizeSettings(globalRaw),
    ...sanitizeSettings(projectRaw),
  };
}

// Trust is only ever granted by a ctx that answers true: a missing or throwing
// isProjectTrusted() means the project file stays ignored.
function ctxTrusted(ctx) {
  if (typeof ctx?.isProjectTrusted !== "function") return false;
  try {
    return ctx.isProjectTrusted() === true;
  } catch {
    return false;
  }
}

// Prefer Pi's trust-aware merge; otherwise honour ctx.isProjectTrusted() and
// fail closed when that API is missing (older Pi, tests, or a bare execute).
export async function resolveSettings(pi, ctx, paths = {}) {
  if (typeof pi?.getSettings === "function") {
    try {
      const piSettings = pi.getSettings();
      if (piSettings && typeof piSettings === "object") {
        return loadSettings({ ...paths, piSettings });
      }
    } catch {
      // Fall through: trust is still taken from ctx, not assumed.
    }
  }
  return loadSettings({ cwd: ctx?.cwd, projectTrusted: ctxTrusted(ctx), ...paths });
}
