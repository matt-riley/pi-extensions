// goals-schema.mjs — declarative schema and zero-dependency validator for .pi/goals.json.
//
// Single source of truth for validation in packages/agents/core-files.mjs and
// JSON Schema generation in scripts/generate-goals-schema.mjs.

export const GOALS_SCHEMA_URL = "https://pi-extensions.mattriley.tools/schemas/goals.schema.json";
export const GOALS_FILENAME = "goals.json";
const GOALS_SCHEMA_VERSION = 1;

const GOAL_ID_RE = /^G[1-9]\d*$/;
const TOP_KEYS = new Set(["$schema", "version", "goals"]);
const GOAL_KEYS = new Set(["id", "subsystem", "goal", "priority", "measure", "verification"]);
const MEASURE_KEYS = new Set(["command", "direction", "bar", "unit", "expectedWork"]);
const DIRECTIONS = new Set(["lower", "higher"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ownKeys(obj) {
  return Object.keys(obj);
}

function checkUnknownKeys(obj, allowed, prefix, errors) {
  for (const key of ownKeys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix}: unknown key "${key}"`);
    }
  }
}

function requireNonEmptyString(obj, key, prefix, errors) {
  if (!Object.hasOwn(obj, key) || typeof obj[key] !== "string" || obj[key].trim().length === 0) {
    errors.push(`${prefix}.${key}: must be a non-empty string`);
    return null;
  }
  return obj[key].trim();
}

/**
 * Validate a parsed .pi/goals.json value.
 * Returns { ok, goals, errors }. Goals are sorted by ascending priority (file order on ties).
 */
export function validateGoals(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    return { ok: false, goals: [], errors: ["goals.json: root must be a JSON object"] };
  }

  checkUnknownKeys(raw, TOP_KEYS, "goals.json", errors);

  if (Object.hasOwn(raw, "$schema") && typeof raw.$schema !== "string") {
    errors.push("goals.json.$schema: must be a string");
  }

  if (!Object.hasOwn(raw, "version") || raw.version !== GOALS_SCHEMA_VERSION) {
    errors.push(`goals.json.version: must be ${GOALS_SCHEMA_VERSION}`);
  }

  if (!Object.hasOwn(raw, "goals") || !Array.isArray(raw.goals)) {
    errors.push("goals.json.goals: must be an array");
    return { ok: false, goals: [], errors };
  }

  const seenIds = new Set();
  const parsed = [];

  for (let i = 0; i < raw.goals.length; i += 1) {
    const item = raw.goals[i];
    const prefix = `goals[${i}]`;
    if (!isPlainObject(item)) {
      errors.push(`${prefix}: must be an object`);
      continue;
    }

    checkUnknownKeys(item, GOAL_KEYS, prefix, errors);

    const id = requireNonEmptyString(item, "id", prefix, errors);
    if (id !== null) {
      if (!GOAL_ID_RE.test(id)) {
        errors.push(`${prefix}.id: must match G<n> (e.g. G1, G2), got "${id}"`);
      } else if (seenIds.has(id)) {
        errors.push(`${prefix}.id: duplicate goal id "${id}"`);
      } else {
        seenIds.add(id);
      }
    }

    const subsystem = requireNonEmptyString(item, "subsystem", prefix, errors);
    const goal = requireNonEmptyString(item, "goal", prefix, errors);
    const verification = requireNonEmptyString(item, "verification", prefix, errors);

    let priority = null;
    if (
      !Object.hasOwn(item, "priority") ||
      typeof item.priority !== "number" ||
      !Number.isInteger(item.priority) ||
      item.priority < 1
    ) {
      errors.push(`${prefix}.priority: must be an integer >= 1`);
    } else {
      priority = item.priority;
    }

    let measure = null;
    if (!Object.hasOwn(item, "measure") || !isPlainObject(item.measure)) {
      errors.push(`${prefix}.measure: must be an object`);
    } else {
      const m = item.measure;
      const mPrefix = `${prefix}.measure`;
      checkUnknownKeys(m, MEASURE_KEYS, mPrefix, errors);
      const command = requireNonEmptyString(m, "command", mPrefix, errors);
      const unit = requireNonEmptyString(m, "unit", mPrefix, errors);

      let direction = null;
      if (
        !Object.hasOwn(m, "direction") ||
        typeof m.direction !== "string" ||
        !DIRECTIONS.has(m.direction)
      ) {
        errors.push(`${mPrefix}.direction: must be "lower" or "higher"`);
      } else {
        direction = m.direction;
      }

      let bar = null;
      if (!Object.hasOwn(m, "bar") || typeof m.bar !== "number" || !Number.isFinite(m.bar)) {
        errors.push(`${mPrefix}.bar: must be a finite number`);
      } else {
        bar = m.bar;
      }

      let expectedWork;
      if (Object.hasOwn(m, "expectedWork")) {
        if (
          typeof m.expectedWork !== "number" ||
          !Number.isSafeInteger(m.expectedWork) ||
          m.expectedWork < 1
        ) {
          errors.push(`${mPrefix}.expectedWork: must be a positive integer`);
        } else {
          expectedWork = m.expectedWork;
        }
      }

      if (command !== null && unit !== null && direction !== null && bar !== null) {
        measure = {
          command,
          direction,
          bar,
          unit,
          ...(expectedWork !== undefined ? { expectedWork } : {}),
        };
      }
    }

    if (id && subsystem && goal && verification && priority !== null && measure) {
      parsed.push({
        id,
        subsystem,
        goal,
        priority,
        measure,
        verification,
        _index: i,
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, goals: [], errors };
  }

  parsed.sort((a, b) => a.priority - b.priority || a._index - b._index);
  const goals = parsed.map(({ _index: _unused, ...goal }) => goal);
  return { ok: true, goals, errors: [] };
}

/** Build the canonical Draft 2020-12 JSON Schema for .pi/goals.json. */
export function buildGoalsJsonSchema() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: GOALS_SCHEMA_URL,
    title: "pi-extensions project goals",
    description:
      "Per-project measurable goals for /project-goals and /empirical-research in packages/agents. Read only in trusted projects.",
    type: "object",
    additionalProperties: false,
    required: ["version", "goals"],
    properties: {
      $schema: {
        type: "string",
        description: "JSON Schema URI for editor validation and autocomplete.",
      },
      version: {
        type: "integer",
        const: GOALS_SCHEMA_VERSION,
        description: "Schema version (currently 1).",
      },
      goals: {
        type: "array",
        description: "Measurable project goals ordered by priority.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "subsystem", "goal", "priority", "measure", "verification"],
          properties: {
            id: {
              type: "string",
              pattern: "^G[1-9][0-9]*$",
              description: "Stable goal identifier (e.g. G1, G2).",
            },
            subsystem: {
              type: "string",
              minLength: 1,
              description: "Subsystem or area this goal covers.",
            },
            goal: {
              type: "string",
              minLength: 1,
              description: "Human-readable statement of the measurable goal.",
            },
            priority: {
              type: "integer",
              minimum: 1,
              description: "Priority order (1 is highest priority).",
            },
            measure: {
              type: "object",
              additionalProperties: false,
              required: ["command", "direction", "bar", "unit"],
              properties: {
                command: {
                  type: "string",
                  minLength: 1,
                  description:
                    "Command emitting one JSON counter line ({ completed, cached, value }).",
                },
                direction: {
                  type: "string",
                  enum: ["lower", "higher"],
                  description: "Whether lower or higher values are better.",
                },
                bar: {
                  type: "number",
                  description: "Target verification bar for the measurement.",
                },
                unit: {
                  type: "string",
                  minLength: 1,
                  description: "Unit of measurement (e.g. s, ms, kb, %).",
                },
                expectedWork: {
                  type: "integer",
                  minimum: 1,
                  description:
                    "Optional exact completed work count required from the counter line.",
                },
              },
            },
            verification: {
              type: "string",
              minLength: 1,
              description: "Gate command that must pass alongside the measurement.",
            },
          },
        },
      },
    },
  };
}
