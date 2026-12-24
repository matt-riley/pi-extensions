import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  resolveSettings,
  sanitizeSettings,
  userSettingsPath,
} from "../settings.mjs";

function tmpSettings(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-settings-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), JSON.stringify(content));
  }
  return dir;
}

test("defaults when no settings files exist", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-empty-"));
  try {
    const s = await loadSettings({
      cwd: dir,
      globalPath: path.join(dir, "missing.json"),
      projectPath: path.join(dir, "missing2.json"),
    });
    assert.equal(s.defaultFormat, "markdown");
    assert.equal(s.defaultMaxChars, 60000);
    assert.equal(s.batchConcurrency, 4);
    assert.equal(s.useGh, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("project overrides global, nested and flat keys both work", async () => {
  const dir = tmpSettings({
    "global.json": { webFetch: { defaultMaxChars: 1000, defaultFormat: "text" } },
    "project.json": { webFetchDefaultFormat: "json" },
  });
  try {
    const s = await loadSettings({
      cwd: dir,
      globalPath: path.join(dir, "global.json"),
      projectPath: path.join(dir, "project.json"),
      projectTrusted: true,
    });
    assert.equal(s.defaultMaxChars, 1000); // from global
    assert.equal(s.defaultFormat, "json"); // project flat key wins
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeSettings: clamps and coerces", () => {
  const s = sanitizeSettings({
    webFetchDefaultMaxChars: "99999999", // clamps to 1_000_000
    webFetchDefaultTimeoutMs: 50, // clamps to 1000
    webFetchBatchConcurrency: 100, // clamps to 10
    webFetchDefaultFormat: "bogus", // ignored
    webFetchIncludeImages: "true", // string bool accepted
    webFetchUseGh: false,
    webFetchExtraHeaders: { "x-a": 1, "x-b": "y" },
  });
  assert.equal(s.defaultMaxChars, 1_000_000);
  assert.equal(s.defaultTimeoutMs, 1000);
  assert.equal(s.batchConcurrency, 10);
  assert.equal(s.defaultFormat, undefined); // invalid format dropped
  assert.equal(s.includeImages, true);
  assert.equal(s.useGh, false);
  assert.deepEqual(s.extraHeaders, { "x-a": "1", "x-b": "y" });
});

test("sanitizeSettings: searxngUrl flat and nested", () => {
  assert.equal(
    sanitizeSettings({ webFetchSearxngUrl: "https://searxng.example.com" }).searxngUrl,
    "https://searxng.example.com",
  );
  assert.equal(
    sanitizeSettings({ webFetch: { searxngUrl: "https://searxng.local" } }).searxngUrl,
    "https://searxng.local",
  );
  // Flat keys override nested (consistent with the other webFetch* keys).
  assert.equal(
    sanitizeSettings({
      webFetchSearxngUrl: "https://flat.example",
      webFetch: { searxngUrl: "https://nested.example" },
    }).searxngUrl,
    "https://flat.example",
  );
  assert.equal(sanitizeSettings({ webFetchSearxngUrl: 42 }).searxngUrl, undefined);
  assert.equal(sanitizeSettings({ webFetchSearxngUrl: "   " }).searxngUrl, undefined);
});

test("sanitizeSettings: broken input ignored", () => {
  assert.deepEqual(sanitizeSettings(null), {});
  assert.deepEqual(sanitizeSettings({ webFetchDefaultMaxChars: "abc" }), {});
  assert.deepEqual(sanitizeSettings({ webFetchExtraHeaders: "nope" }), {});
});

test("defaults survive sanitize", () => {
  const s = sanitizeSettings({});
  assert.deepEqual(s, {});
  const merged = { ...DEFAULT_SETTINGS, ...s };
  assert.equal(merged.defaultFormat, "markdown");
});

function writeProjectLayout(dir, { user, project }) {
  writeFileSync(path.join(dir, "user.json"), JSON.stringify(user));
  mkdirSync(path.join(dir, ".pi"), { recursive: true });
  writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify(project));
  return {
    cwd: dir,
    globalPath: path.join(dir, "user.json"),
    projectPath: path.join(dir, ".pi", "settings.json"),
  };
}

test("untrusted project settings are ignored; user settings still apply", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-untrusted-"));
  try {
    const paths = writeProjectLayout(dir, {
      user: { webFetch: { defaultFormat: "text", defaultMaxChars: 2000 } },
      project: { webFetch: { defaultFormat: "json", defaultMaxChars: 9999, useGh: false } },
    });
    const s = await loadSettings({ ...paths, projectTrusted: false });
    assert.equal(s.defaultFormat, "text");
    assert.equal(s.defaultMaxChars, 2000);
    assert.equal(s.useGh, true); // default; the project value is ignored
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omitted projectTrusted fails closed and ignores project settings", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-fail-closed-"));
  try {
    const paths = writeProjectLayout(dir, {
      user: { webFetch: { defaultFormat: "text" } },
      project: { webFetch: { defaultFormat: "json" } },
    });
    const s = await loadSettings(paths);
    assert.equal(s.defaultFormat, "text");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trusted project settings override user settings", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-trusted-"));
  try {
    const paths = writeProjectLayout(dir, {
      user: { webFetch: { defaultFormat: "text", defaultMaxChars: 2000 } },
      project: { webFetch: { defaultFormat: "json", useGh: false } },
    });
    const s = await loadSettings({ ...paths, projectTrusted: true });
    assert.equal(s.defaultFormat, "json");
    assert.equal(s.defaultMaxChars, 2000); // user value kept when the project omits it
    assert.equal(s.useGh, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing or broken settings files do not throw", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-broken-"));
  try {
    mkdirSync(path.join(dir, ".pi"), { recursive: true });
    writeFileSync(path.join(dir, "user.json"), "{ not json");
    writeFileSync(path.join(dir, ".pi", "settings.json"), "[[[");
    const s = await loadSettings({
      cwd: dir,
      globalPath: path.join(dir, "user.json"),
      projectPath: path.join(dir, ".pi", "settings.json"),
      projectTrusted: true,
    });
    assert.equal(s.defaultFormat, "markdown");
    assert.equal(s.defaultMaxChars, 60000);
    assert.equal(s.useGh, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSettings prefers Pi's merged getSettings over files", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-pi-settings-"));
  try {
    const paths = writeProjectLayout(dir, {
      user: { webFetch: { defaultFormat: "text" } },
      project: { webFetch: { defaultFormat: "json" } },
    });
    const s = await resolveSettings(
      { getSettings: () => ({ webFetch: { defaultFormat: "html", defaultMaxChars: 4000 } }) },
      { cwd: dir, isProjectTrusted: () => false },
      paths,
    );
    assert.equal(s.defaultFormat, "html");
    assert.equal(s.defaultMaxChars, 4000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSettings honours ctx.isProjectTrusted when getSettings is unavailable", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-ctx-trust-"));
  try {
    const paths = writeProjectLayout(dir, {
      user: { webFetch: { defaultFormat: "text", defaultMaxChars: 2000 } },
      project: { webFetch: { defaultFormat: "json" } },
    });
    const trusted = await resolveSettings({}, { cwd: dir, isProjectTrusted: () => true }, paths);
    assert.equal(trusted.defaultFormat, "json");
    assert.equal(trusted.defaultMaxChars, 2000);

    const untrusted = await resolveSettings({}, { cwd: dir, isProjectTrusted: () => false }, paths);
    assert.equal(untrusted.defaultFormat, "text");

    const unknown = await resolveSettings({}, { cwd: dir }, paths);
    assert.equal(unknown.defaultFormat, "text");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSettings falls back to ctx trust when getSettings throws", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-pi-throw-"));
  try {
    const paths = writeProjectLayout(dir, {
      user: { webFetch: { defaultFormat: "text" } },
      project: { webFetch: { defaultFormat: "json" } },
    });
    const s = await resolveSettings(
      {
        getSettings: () => {
          throw new Error("settings unavailable");
        },
      },
      { cwd: dir, isProjectTrusted: () => false },
      paths,
    );
    assert.equal(s.defaultFormat, "text");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSettings fails closed to user settings when getSettings and isProjectTrusted both throw", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-both-throw-"));
  try {
    const paths = writeProjectLayout(dir, {
      user: { webFetch: { defaultFormat: "text" } },
      project: { webFetch: { defaultFormat: "json", defaultMaxChars: 2000 } },
    });
    const s = await resolveSettings(
      {
        getSettings: () => {
          throw new Error("settings unavailable");
        },
      },
      {
        cwd: dir,
        isProjectTrusted: () => {
          throw new Error("trust unavailable");
        },
      },
      paths,
    );
    assert.equal(s.defaultFormat, "text");
    assert.equal(s.defaultMaxChars, DEFAULT_SETTINGS.defaultMaxChars);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the user settings fallback honours PI_CODING_AGENT_DIR like pi does", async () => {
  const agentDir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-agent-dir-"));
  const cwd = mkdtempSync(path.join(os.tmpdir(), "web-fetch-agent-cwd-"));
  try {
    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ webFetch: { defaultFormat: "html" } }),
    );
    const viaLoad = await loadSettings({ cwd, env: { PI_CODING_AGENT_DIR: agentDir } });
    assert.equal(viaLoad.defaultFormat, "html");
    const viaResolve = await resolveSettings(
      {},
      { cwd, isProjectTrusted: () => false },
      {
        env: { PI_CODING_AGENT_DIR: agentDir },
      },
    );
    assert.equal(viaResolve.defaultFormat, "html");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("PI_CODING_AGENT_DIR expands a leading ~ and an empty value means the default location", () => {
  assert.equal(
    userSettingsPath({ PI_CODING_AGENT_DIR: "~/profiles/work" }),
    path.join(os.homedir(), "profiles", "work", "settings.json"),
  );
  assert.equal(
    userSettingsPath({ PI_CODING_AGENT_DIR: "" }),
    path.join(os.homedir(), ".pi", "agent", "settings.json"),
  );
  assert.equal(userSettingsPath({}), path.join(os.homedir(), ".pi", "agent", "settings.json"));
});

test("PI_CODING_AGENT_DIR expands a lone ~ and a Windows ~\\ prefix", () => {
  assert.equal(
    userSettingsPath({ PI_CODING_AGENT_DIR: "~" }),
    path.join(os.homedir(), "settings.json"),
  );
  assert.equal(
    userSettingsPath({ PI_CODING_AGENT_DIR: "~\\profiles\\work" }),
    path.join(os.homedir(), "profiles\\work", "settings.json"),
  );
});

test("pi-extensions.json overrides legacy settings.json and honours project trust", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-fetch-ext-json-"));
  try {
    const legacyPaths = writeProjectLayout(dir, {
      user: { webFetch: { defaultFormat: "text", defaultMaxChars: 2000 } },
      project: { webFetch: { defaultFormat: "json" } },
    });
    const extensionsUserPath = path.join(dir, "user-pi-extensions.json");
    const extensionsProjectPath = path.join(dir, ".pi", "pi-extensions.json");
    writeFileSync(
      extensionsUserPath,
      JSON.stringify({ webFetch: { defaultFormat: "html", useGh: false } }),
    );
    writeFileSync(extensionsProjectPath, JSON.stringify({ webFetch: { defaultFormat: "raw" } }));

    const untrusted = await loadSettings({
      ...legacyPaths,
      extensionsUserPath,
      extensionsProjectPath,
      projectTrusted: false,
    });
    assert.equal(untrusted.defaultFormat, "html"); // user pi-extensions.json beats legacy settings.json
    assert.equal(untrusted.defaultMaxChars, 2000); // unset in pi-extensions.json falls back to legacy
    assert.equal(untrusted.useGh, false);

    const trusted = await loadSettings({
      ...legacyPaths,
      extensionsUserPath,
      extensionsProjectPath,
      projectTrusted: true,
    });
    assert.equal(trusted.defaultFormat, "raw"); // trusted project pi-extensions.json wins
    assert.equal(trusted.useGh, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
