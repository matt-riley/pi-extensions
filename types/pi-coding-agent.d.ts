// Ambient type stubs for "@earendil-works/pi-coding-agent".
//
// The real package publishes richer types than pi's runtime actually
// enforces (e.g. AgentToolResult.details is declared required, but every
// shipped extension in this repo omits it and pi runs them fine). Rather
// than fight that mismatch — or bloat the tree with the package's ~140
// transitive devDependencies — this stub covers exactly the members these
// extensions import, typed to match the *duck-typed* contract the code
// already assumes (see the local UiCtx/UiLite interfaces this replaces).
//
// Keep this file's exports in sync with `grep -h '@earendil-works/pi-coding-agent' packages/*/*.mjs packages/*/*.ts`.

declare module "@earendil-works/pi-coding-agent" {
  /** One content block returned to the model. */
  export interface AgentToolContentBlock {
    type: string;
    text?: string;
    [key: string]: unknown;
  }

  /** Final or partial result produced by a tool. `details` is optional here —
   * pi's runtime does not require it even though the published SDK types do. */
  export interface AgentToolResult<T = unknown> {
    content: AgentToolContentBlock[];
    details?: T;
    usage?: unknown;
    isError?: boolean;
    terminate?: boolean;
    addedToolNames?: string[];
  }

  export type AgentToolUpdateCallback<T = unknown> = (partial: AgentToolResult<T>) => void;

  /** TUI object handed to the custom footer renderer — used to request re-renders. */
  export interface FooterTui {
    requestRender?(): void;
  }

  /** Data exposed only through the footer renderer, not otherwise reachable by extensions. */
  export interface FooterData {
    getGitBranch?(): string | null;
    getExtensionStatuses?(): ReadonlyMap<string, string>;
    onBranchChange?(cb: () => void): () => void;
  }

  /** Callback passed to `ctx.ui.setFooter`. */
  export interface FooterCallback {
    (
      tui: FooterTui,
      theme: ExtensionUIContext["theme"],
      footerData: FooterData,
    ): {
      invalidate(): void;
      render(width: number): string[];
      dispose?: () => void;
    };
  }

  export interface ExtensionUIContext {
    notify?(title: string, level?: string): void;
    setStatus?(id: string, text: string | undefined): void;
    setWidget?(id: string, lines: string[] | undefined): void;
    setFooter?(footer: FooterCallback | undefined): void;
    editor?(title: string, prefill?: string): Promise<string | undefined>;
    getEditorText?(): string;
    setEditorText?(text: string): void;
    select?(title: string, options: string[]): Promise<string | undefined>;
    confirm?(title: string, message: string): Promise<boolean>;
    input?(title: string, value?: string): Promise<string | undefined>;
    theme?: {
      fg?: (color: string, text: string) => string;
      /** Opening escape of a theme color, for text styled outside pi's helpers. */
      getFgAnsi?: (color: string) => string;
      getBgAnsi?: (color: string) => string;
    };
    [key: string]: unknown;
  }

  /** Loose, duck-typed context object passed to event handlers, tool
   * `execute`, and command handlers alike — real contexts carry more, but
   * every extension in this repo only ever reads this subset. */
  export interface ExtensionContext {
    cwd?: string;
    hasUI?: boolean;
    /** "tui", "rpc", "json" or "print"; hasUI is also true in rpc, so terminal-only features check this. */
    mode?: string;
    isProjectTrusted?(): boolean;
    /** Command contexts only, pi 1.8.0+. */
    getSystemPromptOptions?(): BuildSystemPromptOptions;
    model?: { id?: string; provider?: string; [key: string]: unknown };
    /** Session-scoped models ([{ model, thinkingLevel? }]); empty means all. */
    scopedModels?: Array<{ model?: unknown; thinkingLevel?: string }>;
    modelRegistry?: {
      getModel?: (provider: string, id: string) => unknown;
      find?: (provider: string, id: string) => unknown;
      getAvailable?: () => unknown[] | Promise<unknown[]>;
      streamSimple?: (model: unknown, context: unknown, options?: unknown) => unknown;
      isUsingOAuth?: (model: unknown) => boolean;
    };
    sessionManager?: {
      getBranch?(): unknown[];
      getSessionId?(): string;
      getSessionFile?(): string;
    };
    signal?: AbortSignal;
    thinkingLevel?: string;
    shutdown(): void;
    isIdle?(): boolean;
    getContextUsage?():
      | { tokens: number | null; contextWindow: number; percent: number | null }
      | undefined;
    compact?(options?: {
      customInstructions?: string;
      onComplete?: (result: unknown) => void;
      onError?: (error: Error) => void;
    }): void;
    ui?: ExtensionUIContext;
    [key: string]: unknown;
  }

  /** What pi loaded into the prompt, from `ctx.getSystemPromptOptions()` (pi 1.8.0+, command contexts). */
  export interface BuildSystemPromptOptions {
    cwd: string;
    contextFiles?: Array<{ path: string; content: string }>;
    skills?: Array<{ name: string; filePath: string; [key: string]: unknown }>;
    [key: string]: unknown;
  }

  export type ExtensionCommandContext = ExtensionContext;

  /** The physical model (and level) a router picked, or the one that answered. */
  export interface ModelRouteTarget {
    model?: unknown;
    thinkingLevel?: string;
    provider?: string;
    id?: string;
    [key: string]: unknown;
  }

  /** What pi hands `route()` before every request made with a virtual model. */
  export interface ModelRouteRequest<TState = unknown> {
    model?: unknown;
    thinkingLevel?: string;
    reason: "user" | "continuation" | "retry" | "direct";
    previous?: ModelRouteTarget | null;
    failed?: (ModelRouteTarget & { message?: unknown }) | null;
    state?: TState;
    messages: readonly any[];
    signal?: AbortSignal;
  }

  /** What `route()` returns: the physical model and level for this request. */
  export interface ModelRoute<TState = unknown> {
    model: unknown;
    thinkingLevel?: string;
    state?: TState;
  }

  /** A selectable model that picks a physical model for each request. */
  export interface VirtualModelDefinition<TState = unknown> {
    provider: string;
    id: string;
    name?: string;
    thinkingLevels?: string[];
    contextWindow?: number;
    maxTokens?: number;
    input?: string[];
    route(
      request: ModelRouteRequest<TState>,
      ctx: ExtensionContext,
    ): ModelRoute<TState> | Promise<ModelRoute<TState>>;
  }

  /** Where a registered tool, command, or extension was loaded from. Pi sets this; tools do not. */
  export interface SourceInfo {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  }

  /** MCP-shaped hints. Author-declared and not verified by pi. */
  export interface ToolAnnotations {
    /** The tool does not modify its environment. */
    readOnlyHint?: boolean;
    /** The tool may delete or overwrite data. Meaningful when not read-only. */
    destructiveHint?: boolean;
    /** Repeating a call with the same arguments has no further effect. */
    idempotentHint?: boolean;
    /** The tool reaches external entities, such as the web. */
    openWorldHint?: boolean;
  }

  export interface ToolInfo {
    name: string;
    description?: string;
    parameters?: unknown;
    promptGuidelines?: string[];
    exposure: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
    annotations?: ToolAnnotations;
    sourceInfo: SourceInfo;
    [key: string]: unknown;
  }

  export interface ToolDefinition<TParams = unknown, TDetails = unknown> {
    name: string;
    label?: string;
    description?: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    /** How the model reaches the tool; `deferred` keeps it out of the prompt until loaded. */
    exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
    /** Hints for permission checks. See Pi 1.4.0 ToolAnnotations. */
    annotations?: ToolAnnotations;
    /**
     * Whether registering a direct or model-only tool activates it. Deferred
     * and other non-direct exposures are never activated on registration.
     */
    defaultActive?: boolean;
    parameters: TParams;
    execute(
      toolCallId: string,
      params: any,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
      ctx: ExtensionContext,
    ): Promise<AgentToolResult<TDetails>>;
    renderResult?: (...args: unknown[]) => unknown;
  }

  export interface CommandDefinition {
    description?: string;
    handler(args: string, ctx: ExtensionCommandContext): void | Promise<void>;
  }

  export interface FlagDefinition {
    description?: string;
    type: "boolean" | "string" | "number";
    default?: unknown;
  }

  export interface ShortcutDefinition {
    description?: string;
    handler(ctx: ExtensionContext): void | Promise<void>;
  }

  export interface ExecResult {
    code: number;
    stdout: string;
    stderr: string;
  }

  export interface EventBus {
    emit(name: string, payload?: unknown): void;
    on?(name: string, handler: (payload: unknown) => void): void;
  }

  /** What a Markdown transformer is told about the text it rewrites. */
  export interface MarkdownTransformContext {
    /** "user", "assistant", "assistant-thinking", or an opted-in surface such as "custom". */
    messageType: string;
    isStreaming?: boolean;
    availableWidth?: number;
    /** Saved entry's id and ISO time; undefined for a live message. */
    messageId?: string;
    timestamp?: string;
  }

  /** The object every extension's default export receives. */
  export interface ExtensionAPI {
    registerCommand(name: string, def: CommandDefinition): void;
    registerTool<TParams = unknown, TDetails = unknown>(
      def: ToolDefinition<TParams, TDetails>,
    ): void;
    registerFlag(name: string, def: FlagDefinition): void;
    registerShortcut(keybinding: string, def: ShortcutDefinition): void;
    on(event: string, handler: (event: any, ctx: ExtensionContext) => any): void;
    /** Register a virtual model; replaces the same provider/id registration. */
    registerVirtualModel<TState = unknown>(def: VirtualModelDefinition<TState>): void;
    unregisterVirtualModel(provider: string, id: string): void;
    exec(cmd: string, args: string[], opts?: { timeout?: number }): Promise<ExecResult>;
    getActiveTools(): string[];
    /** Every registered tool, including exposure and annotations. */
    getAllTools(): ToolInfo[];
    setActiveTools(tools: string[]): void;
    /** Switch the session model; false means no authentication for it. */
    setModel(model: unknown): Promise<boolean> | boolean;
    /** Switch the session thinking level; clamped to the current model. */
    setThinkingLevel(level: string): void;
    /** Current effective thinking level. */
    getThinkingLevel(): string;
    /** Persist extension data. Custom entries do NOT enter LLM context. */
    appendEntry(customType: string, data?: unknown): void;
    /** Pi 0.80.4+: draw custom entries of this type in the interactive transcript. */
    registerEntryRenderer(
      customType: string,
      renderer: (
        entry: { customType: string; data?: unknown },
        options: { expanded: boolean },
        theme: { fg?: (color: string, text: string) => string },
      ) => { render(width: number): string[]; invalidate(): void } | undefined,
    ): void;
    getFlag(name: string): unknown;
    /** Display-only Markdown rewrite before pi renders it; one per extension, chained in load order. */
    registerMarkdownTransformer(
      transformer: (markdown: string, context: MarkdownTransformContext) => string,
      options?: { messageTypes?: string[] },
    ): void;
    /** Effective settings (global + project merged); compaction budget lives under `compaction`. */
    getSettings?(): {
      compaction?: {
        keepRecentTokens?: number;
        modelOverrides?: Record<string, { keepRecentTokens?: number }>;
      };
    };
    sendUserMessage(text: string, opts?: { deliverAs?: string }): Promise<void>;
    sendMessage(
      message: { customType: string; content: string; display?: boolean; details?: unknown },
      opts?: { triggerTurn?: boolean; deliverAs?: string },
    ): void;
    events: EventBus;
  }

  /** The running Pi's version string. */
  export const VERSION: string;

  /** Directory pi stores per-user agent config/state under (~/.pi/agent). */
  export function getAgentDir(): string;

  /** Splits `---\nyaml\n---\nbody` frontmatter from a Markdown file's text. */
  export function parseFrontmatter(content: string): {
    frontmatter: Record<string, unknown>;
    body: string;
  };

  // --- pi-subagents' spawn.mjs also value-imports these at runtime. spawn.mjs
  // itself is untyped (see types/mjs-modules.d.ts), so these only need to
  // exist for module-resolution purposes; they stay intentionally coarse.
  export function createAgentSession(options: any): Promise<any> | any;
  export class DefaultResourceLoader {
    constructor(...args: any[]);
  }
  export class SessionManager {
    constructor(...args: any[]);
  }
}
