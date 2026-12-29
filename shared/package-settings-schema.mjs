// package-settings-schema.mjs — declarative setting definitions for pi-extensions.json.
//
// Single source of truth for validation in shared/package-settings.mjs and JSON
// Schema generation in scripts/generate-settings-schema.mjs. Keep secrets out of
// this file; API keys stay in environment variables or lore's key file.

export const SCHEMA_URL = "https://pi-extensions.mattriley.tools/schemas/settings.schema.json";
export const SETTINGS_FILENAME = "pi-extensions.json";

export const SETTINGS_SCHEMA = {
  agents: {
    description: "Options for /design-principles, /project-goals, and /empirical-research.",
    properties: {
      allowExperiments: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        description: "Allow /empirical-research to run throwaway experiments and measurements.",
      },
      sampleRuns: {
        type: "integer",
        min: 2,
        max: 20,
        default: 3,
        description:
          "Number of uncached measurement samples per goal comparison in /empirical-research.",
      },
      commandTimeoutMs: {
        type: "integer",
        min: 1000,
        max: 600000,
        default: 60000,
        description: "Timeout in milliseconds for goal measurement and gate commands.",
      },
      worktreeSetup: {
        type: "string",
        nullable: true,
        default: null,
        description:
          "Optional shell command run in a new throwaway worktree before /empirical-research experiments (for example, to link or install dependencies).",
      },
      evalMaxRuns: {
        type: "integer",
        min: 2,
        max: 8,
        default: 8,
        description: "Maximum isolated model runs for /empirical-research --eval --live.",
      },
      evalTimeoutSeconds: {
        type: "integer",
        min: 10,
        max: 90,
        default: 90,
        description: "Per-run timeout in seconds for /empirical-research --eval --live.",
      },
      evalMaxTurns: {
        type: "integer",
        min: 1,
        max: 6,
        default: 6,
        description: "Maximum turns per isolated run for /empirical-research --eval --live.",
      },
      evalMaxCostUsd: {
        type: "number",
        exclusiveMin: 0,
        max: 2,
        default: 2,
        description: "Maximum reported USD cost ceiling for /empirical-research --eval --live.",
      },
    },
  },
  budget: {
    description: "Proactive turn, token, and USD cost guardrails.",
    properties: {
      maxTurns: {
        type: "integer",
        nullable: true,
        min: 1,
        default: null,
        env: "PI_BUDGET_MAX_TURNS",
        description: "Maximum turns per run before pausing for confirmation (null disables).",
      },
      maxCost: {
        type: "number",
        nullable: true,
        exclusiveMin: 0,
        default: null,
        env: "PI_BUDGET_MAX_COST",
        stripDollar: true,
        description: "Maximum USD cost per run before pausing for confirmation (null disables).",
      },
      maxTokens: {
        type: "integer",
        nullable: true,
        min: 1,
        default: null,
        env: "PI_BUDGET_MAX_TOKENS",
        description: "Maximum tokens per run before pausing for confirmation (null disables).",
      },
    },
  },
  decisionRows: {
    description: "Compact transcript rows for extension decisions.",
    properties: {
      mode: {
        type: "enum",
        values: ["changes", "all", "off"],
        default: "changes",
        env: "PI_DECISION_ROWS",
        envOffMeans: "off",
        description: "Transcript row verbosity: changes, all, or off.",
      },
    },
  },
  deslop: {
    description: "Machine-writing pattern detector and TypeSafe verifier.",
    properties: {
      enabled: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_DESLOP",
        description: "Enable deslop checks on edited prose.",
      },
      verify: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_DESLOP_VERIFY",
        description: "Send pattern findings to TypeSafe for verification.",
      },
    },
  },
  diagnosisNudge: {
    description: "Failure triage and environment-fact learning.",
    properties: {
      triage: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_DIAGNOSIS_TRIAGE",
        description: "Classify tool failures with TypeSafe Jev.",
      },
      envFacts: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_DIAGNOSIS_ENV_FACTS",
        description: "Learn recurring environment facts across sessions.",
      },
    },
  },
  emphasis: {
    description: "Transcript emphasis rendering, claim pills, and reply-style guidance.",
    properties: {
      enabled: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_EMPHASIS",
        description: "Enable transcript emphasis drawing and guidance.",
      },
      guidance: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_EMPHASIS_GUIDANCE",
        description: "Add the reply-style guidance section to the system prompt.",
      },
      evidence: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_EMPHASIS_EVIDENCE",
        description: "Match claim pills against done-gate evidence.",
      },
      paths: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_EMPHASIS_PATHS",
        description: "Check mentioned file paths on disk.",
      },
      color: {
        type: "string",
        default: "mdLink",
        env: "PI_EMPHASIS_COLOR",
        description: "Theme colour token used for emphasised bold spans.",
      },
      roundCaps: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_EMPHASIS_ROUND_CAPS",
        description: "Draw rounded pill caps in the terminal.",
      },
      pillIcons: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_EMPHASIS_PILL_ICONS",
        description: "Draw icons inside emphasis pills.",
      },
    },
  },
  footer: {
    description: "Status footer, usage inspector, and optional model-visible meter.",
    properties: {
      meter: {
        type: "boolean",
        booleanStyle: "opt-in",
        default: false,
        env: "PI_FOOTER_METER",
        description: "Include the model-visible cost and context meter in provider requests.",
      },
    },
  },
  guardrail: {
    description: "Tool-call approval gate, dependency sentinel, and sensitive-result masking.",
    properties: {
      enabled: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_GUARDRAIL",
        description: "Enable guardrail checks.",
      },
      deps: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_GUARDRAIL_DEPS",
        description: "Confirm dependency manifest edits.",
      },
      mask: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_GUARDRAIL_MASK",
        description: "Mask sensitive values in tool results.",
      },
      repoFiles: {
        type: "stringArray",
        default: [".github/renovate.json"],
        description:
          "Files a folder needs before `gh repo create --source` may publish it (an empty list turns this off).",
      },
      timeoutMs: {
        type: "number",
        exclusiveMin: 0,
        default: 4000,
        env: "PI_GUARDRAIL_TIMEOUT_MS",
        description: "Guardrail judge timeout in milliseconds.",
      },
    },
  },
  planMode: {
    description: "Optional project context for /plan mode.",
    properties: {
      includePrinciplesAndGoals: {
        type: "boolean",
        booleanStyle: "opt-in",
        default: false,
        description:
          "Include trusted project .pi/principles.md and .pi/goals.json in /plan prompts (off by default).",
      },
    },
  },
  promptCoach: {
    description: "Prompt rewriting and intent checks.",
    properties: {
      provider: {
        type: "enum",
        values: ["openai", "deepseek"],
        nullable: true,
        default: null,
        env: "PI_PROMPT_COACH_PROVIDER",
        description: "Force a specific provider (openai or deepseek) instead of auto-selecting.",
      },
      baseUrl: {
        type: "url",
        nullable: true,
        default: null,
        env: "PI_PROMPT_COACH_BASE_URL",
        description: "Override the provider base URL (http or https).",
      },
      model: {
        type: "string",
        nullable: true,
        default: null,
        env: "PI_PROMPT_COACH_MODEL",
        description: "Override the rewrite model ID.",
      },
      timeoutMs: {
        type: "number",
        exclusiveMin: 0,
        default: 60000,
        env: "PI_PROMPT_COACH_TIMEOUT_MS",
        description: "Rewrite request deadline in milliseconds.",
      },
      intentThreshold: {
        type: "number",
        min: 0,
        max: 1,
        default: 0.7,
        env: "PI_PROMPT_COACH_INTENT_THRESHOLD",
        clampEnv: true,
        description: "Intent-classifier confidence threshold (0 to 1).",
      },
      intentTimeoutMs: {
        type: "number",
        exclusiveMin: 0,
        default: 2500,
        env: "PI_PROMPT_COACH_INTENT_TIMEOUT_MS",
        description: "Intent check deadline in milliseconds.",
      },
      readFiles: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_PROMPT_COACH_READ_FILES",
        description: "Allow prompt-coach to read repository files for context.",
      },
    },
  },
  quality: {
    description: "Code quality checks and optional breakpoint suggestions.",
    properties: {
      breakpoint: {
        type: "boolean",
        booleanStyle: "opt-in",
        default: false,
        env: "PI_QUALITY_BREAKPOINT",
        description: "Suggest /simplify when a turn looks like a good refactoring breakpoint.",
      },
      breakpointThreshold: {
        type: "number",
        exclusiveMin: 0,
        max: 1,
        default: 0.5,
        env: "PI_QUALITY_BREAKPOINT_THRESHOLD",
        description: "Minimum probability (0 < x <= 1) to trigger a breakpoint suggestion.",
      },
      breakpointCooldown: {
        type: "integer",
        min: 1,
        default: 3,
        env: "PI_QUALITY_BREAKPOINT_COOLDOWN",
        description: "Minimum user turns between breakpoint suggestions.",
      },
    },
  },
  review: {
    description: "Diff review tools and automatic change-check settle hook.",
    properties: {
      changeCheck: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_CHANGE_CHECK",
        description: "Enable the automatic change-check hook after edits settle.",
      },
    },
  },
  router: {
    description: "Difficulty-based model routing and stuck-turn baseline tracking.",
    properties: {
      enabled: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_ROUTER",
        description: "Enable the virtual router model.",
      },
      share: {
        type: "enum",
        values: ["window", "prompt"],
        default: "window",
        env: "PI_ROUTER_SHARE",
        description: "Context shared with the difficulty judge: window or prompt.",
      },
      presentation: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_ROUTER_PRESENTATION",
        description: "Show routing status and annotations.",
      },
      playbooks: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_ROUTER_PLAYBOOKS",
        description: "Enable router playbook guidance.",
      },
      threshold: {
        type: "number",
        exclusiveMin: 0,
        default: 1.5,
        env: "PI_ROUTER_THRESHOLD",
        description: "Difficulty rating at or above which requests escalate to the mid tier.",
      },
      frontierThreshold: {
        type: "number",
        exclusiveMin: 0,
        default: 2.5,
        env: "PI_ROUTER_FRONTIER_THRESHOLD",
        description: "Difficulty rating at or above which requests escalate to the frontier tier.",
      },
      timeoutMs: {
        type: "number",
        exclusiveMin: 0,
        default: 4000,
        env: "PI_ROUTER_TIMEOUT_MS",
        description: "Difficulty judge deadline in milliseconds.",
      },
      stuckBaseline: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_ROUTER_STUCK_BASELINE",
        description: "Record per-repo completed turn baselines for stuck detection.",
      },
    },
  },
  safeCompact: {
    description: "Handoff snapshot persistence before compaction.",
    properties: {
      dir: {
        type: "string",
        nullable: true,
        default: null,
        env: "PI_SAFE_COMPACT_DIR",
        description: "Override directory for safe-compact handoff snapshots.",
      },
    },
  },
  skillSelect: {
    description: "Skill discovery roots and TypeSafe tie-breaking.",
    properties: {
      library: {
        type: "stringArray",
        default: [],
        env: "PI_SKILL_LIBRARY",
        description: "Additional skill library root directories (searched before default roots).",
      },
      tiebreak: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_SKILL_SELECT_TIEBREAK",
        description: "Use TypeSafe Jev to break close skill-ranking ties.",
      },
    },
  },
  toasts: {
    description: "Overlay toast notifications.",
    properties: {
      capture: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_TOAST_CAPTURE",
        description: "Capture ctx.ui.notify calls into the toast overlay.",
      },
      width: {
        type: "number",
        exclusiveMin: 0,
        default: 44,
        env: "PI_TOAST_WIDTH",
        description: "Toast overlay width in columns.",
      },
      maxVisible: {
        type: "integer",
        min: 1,
        default: 3,
        env: "PI_TOAST_MAX_VISIBLE",
        floorEnv: true,
        description: "Maximum number of toasts shown at once.",
      },
      maxChars: {
        type: "integer",
        min: 1,
        default: 140,
        env: "PI_TOAST_MAX_CHARS",
        floorEnv: true,
        description: "Maximum characters per toast message.",
      },
      historyLimit: {
        type: "integer",
        min: 1,
        default: 20,
        env: "PI_TOAST_HISTORY",
        floorEnv: true,
        description: "Maximum entries retained in toast history.",
      },
      timeoutInfo: {
        type: "number",
        exclusiveMin: 0,
        default: 4000,
        env: "PI_TOAST_TIMEOUT_INFO",
        description: "Auto-dismiss timeout for info toasts in milliseconds.",
      },
      timeoutWarning: {
        type: "number",
        exclusiveMin: 0,
        default: 6000,
        env: "PI_TOAST_TIMEOUT_WARNING",
        description: "Auto-dismiss timeout for warning toasts in milliseconds.",
      },
      timeoutError: {
        type: "number",
        exclusiveMin: 0,
        default: 8000,
        env: "PI_TOAST_TIMEOUT_ERROR",
        description: "Auto-dismiss timeout for error toasts in milliseconds.",
      },
    },
  },
  typesafe: {
    description: "TypeSafe System One client settings (keep TYPESAFE_API_KEY in the environment).",
    properties: {
      baseUrl: {
        type: "url",
        default: "https://api.typesafe.ai/v1",
        env: "TYPESAFE_BASE_URL",
        failClosedEnv: true,
        description: "TypeSafe API base URL (http or https).",
      },
      model: {
        type: "string",
        default: "jev-1.16.0",
        env: "TYPESAFE_MODEL",
        description: "Default TypeSafe Jev model.",
      },
      timeoutMs: {
        type: "integer",
        min: 1,
        default: 30000,
        env: "TYPESAFE_TIMEOUT_MS",
        description: "Default TypeSafe request timeout in milliseconds.",
      },
      injectionWarnings: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_INJECTION_WARNINGS",
        description: "Screen untrusted tool results for prompt injection.",
      },
      maskEmails: {
        type: "boolean",
        booleanStyle: "opt-in",
        default: false,
        env: "PI_MASK_EMAILS",
        description: "Mask email addresses before sending state to TypeSafe.",
      },
    },
  },
  watchPr: {
    description: "Automatic pull-request watcher.",
    properties: {
      enabled: {
        type: "boolean",
        booleanStyle: "opt-out",
        default: true,
        env: "PI_PR_WATCH",
        description: "Watch PRs opened during the session and wake the agent on updates.",
      },
      seconds: {
        type: "number",
        exclusiveMin: 0,
        default: 60,
        env: "PI_PR_WATCH_SECONDS",
        description: "Polling interval in seconds.",
      },
    },
  },
  webFetch: {
    description: "Browser-grade web fetching, extraction, and web search defaults.",
    properties: {
      defaultFormat: {
        type: "enum",
        values: ["markdown", "html", "text", "json", "raw"],
        default: "markdown",
        description: "Default output format for web_fetch.",
      },
      defaultMaxChars: {
        type: "integer",
        min: 1000,
        max: 1_000_000,
        default: 60000,
        description: "Default character budget for fetched content.",
      },
      defaultTimeoutMs: {
        type: "integer",
        min: 1000,
        max: 120_000,
        default: 15000,
        description: "Default fetch timeout in milliseconds.",
      },
      batchConcurrency: {
        type: "integer",
        min: 1,
        max: 10,
        default: 4,
        description: "Maximum parallel fetches in batch_web_fetch.",
      },
      userAgent: {
        type: "string",
        default: "",
        description: "Custom User-Agent header (empty uses the built-in browser UA).",
      },
      extraHeaders: {
        type: "stringRecord",
        default: {},
        description: "Additional HTTP request headers sent with fetches.",
      },
      followAlternates: {
        type: "boolean",
        default: true,
        description: "Follow <link rel=alternate> feeds when HTML extracts thin.",
      },
      includeImages: {
        type: "boolean",
        default: false,
        description: "Include image links in markdown output.",
      },
      useGh: {
        type: "boolean",
        default: true,
        description: "Prefer the gh CLI for GitHub URLs when available.",
      },
      searxngUrl: {
        type: "url",
        allowEmpty: true,
        default: "",
        description: "Optional SearXNG instance URL for web_search (empty uses DuckDuckGo).",
      },
    },
  },
};
