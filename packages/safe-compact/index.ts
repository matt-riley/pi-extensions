// index.ts — pi extension: safe self-compaction with Jev making the judgment calls.
//
// Hybrid trigger: below --compact-soft-at nothing happens; between soft and
// hard, Jev decides whether this turn boundary is a clean place to compact;
// at --compact-at (or when the agent calls self_compact) it compacts at that
// boundary. In the soft band a warm prompt cache (the last reply was mostly
// cache reads and recent) holds compaction off: it would throw the cache away.
// The hard threshold, self_compact and /safe-compact never wait for it. The
// summary itself is assembled by plan.mjs from spans Jev
// selected and verified. Any failure returns nothing, so pi's native
// compaction runs, and the manual `/safe-compact` command still uses
// ctx.compact() for the idle case.

import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { loadPackageSettings } from "../../shared/package-settings.mjs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { positiveNumber } from "../../shared/env-flag.mjs";
import { askSystemOne } from "../../shared/systemone.mjs";
import { bindSystemOne, compactionUsage } from "../../shared/systemone-session.mjs";
import { formatTaskStateHint, getTaskState } from "../../shared/task-state.mjs";
import { LOCAL_DESTRUCTIVE, LOCAL_READ } from "../../shared/tool-annotations.mjs";
import { judgeMoment } from "../../shared/jev-moment.mjs";
import {
  buildBoundaryCompaction,
  cacheWarmth,
  composeHandoff,
  decideTrigger,
  fileListsFromDetails,
  memoizeAsk,
  mergeFileLists,
  planBoundary,
  projectBranchEntries,
} from "./plan.mjs";
import { describePrompt, promptLine, sectionSizes } from "./prompt-sections.mjs";
import { estimateTokens, messageText } from "./segment.mjs";

const DEFAULT_SOFT = 50;
const DEFAULT_HARD = 70;
const MAX_HARD = 90;
/**
 * A turn counts as warm when this share of its prompt was a cache read. Turns
 * in a live session are bimodal (about 90% read, or about 0 after a miss), so
 * the exact cut matters little; 70% leaves out turns a big tool result or a
 * model switch mostly re-billed.
 */
const DEFAULT_CACHE_AT = 70;
/** pi stops warming an idle session's cache after 30 minutes, so past this it is presumed gone. */
const DEFAULT_CACHE_FOR_MIN = 30;
const MOMENT_TIMEOUT_MS = 8000;
/** The whole handoff, hard stop: a boundary must not wait on a slow API forever. */
const HANDOFF_TIMEOUT_MS = 90_000;
/**
 * Past this, optional work stops. Segment judging and verification are what the
 * handoff needs, and they finish in seconds; the selections that turn a big tool
 * result into a pointer are an enrichment, so an entry keeps its own excerpt
 * rather than paying for one more request.
 */
const ENRICH_DEADLINE_MS = 20_000;
const RECENT_ENTRIES = 8;
const DEFAULT_KEEP_RECENT = 20000;
/**
 * Tokens the context must grow after a rejected handoff before the next try.
 * Retrying at every turn rebuilt the same handoff and was rejected the same way.
 */
const RETRY_GROWTH = 10000;
/**
 * The window percentages are measured against, at most. On a 1M-token model
 * 50% is 500K, and every turn re-sends that prefix: measured compactions here
 * fired at p50 266K, with cache reads 60% of all spend. Capping the window
 * makes a 1M model compact where a 272K one does.
 */
const MAX_EFFECTIVE_WINDOW = 300_000;

/** Where pre-compaction transcripts live: the agent dir, never the repository. */
const SNAPSHOT_DIR = ".pi/agent/safe-compact";
/** A long session compacts many times; keep the newest few and no more. */
const MAX_SNAPSHOTS = 50;

type Snapshot = { file: string; restore: { path: string; entries: number } };

/** One signal that fires when any input does; none if there is nothing to watch. */
function anySignal(signals: Array<AbortSignal | undefined>) {
  const live = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  return live.length === 0 ? undefined : AbortSignal.any(live);
}

function snapshotDir(env = process.env, ctx?: ExtensionContext) {
  const override = loadPackageSettings("safeCompact", { env, ctx }).dir ?? "";
  return override || join(homedir(), SNAPSHOT_DIR);
}

/** `~`-shortened for the handoff, which is read by a model paying per token. */
function displayPath(file: string) {
  const home = homedir();
  return file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

/** Names are millisecond timestamps, so sort order is write order. */
function pruneSnapshots(dir: string, keeping: string) {
  const stale = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .toReversed()
    .slice(MAX_SNAPSHOTS)
    .map((name) => join(dir, name))
    .filter((file) => file !== keeping);
  for (const file of stale) rmSync(file, { force: true });
}

/** Context usage as a percentage of the capped window. */
const usedPercent = (usage: { tokens?: number | null; percent?: number | null } | undefined) => {
  const percent = usage?.percent;
  if (percent === null || percent === undefined) return percent;
  return Math.max(percent, ((usage?.tokens ?? 0) / MAX_EFFECTIVE_WINDOW) * 100);
};

type Ask = (request: {
  state: unknown;
  questions: unknown;
  signal?: AbortSignal;
}) => Promise<unknown>;

const minutesAgo = (ageMs: number) => `${Math.floor(ageMs / 60_000)}m ago`;

export default function safeCompact(pi: ExtensionAPI, options: { ask?: Ask } = {}) {
  bindSystemOne(pi, "safe-compact");
  // One memo per session: a retry or an overlapping span reuses old answers.
  const ask = memoizeAsk(options.ask ?? askSystemOne);

  pi.registerFlag("compact-soft-at", {
    description: `Context % where Jev starts looking for a clean moment to compact (default ${DEFAULT_SOFT})`,
    type: "string",
  });
  pi.registerFlag("compact-at", {
    description: `Context % where compaction happens regardless of moment (default ${DEFAULT_HARD}, max ${MAX_HARD})`,
    type: "string",
  });
  pi.registerFlag("compact-cache-at", {
    description: `Cache-read % of the last prompt that counts as a warm cache; a warm cache holds off soft-band compaction (default ${DEFAULT_CACHE_AT})`,
    type: "string",
  });
  pi.registerFlag("compact-cache-for", {
    description: `Minutes after the last reply that its cache still counts as warm (default ${DEFAULT_CACHE_FOR_MIN})`,
    type: "string",
  });

  let pendingNote: string | undefined;
  let requested = false;
  let compacting = false;
  let noteConsumed = false;
  /** Context size at the last rejected handoff; null once one succeeds. */
  let rejectedAt: number | null = null;
  // Tokens when Jev last said "not yet": the moment is not re-judged every turn.
  let waitedAt: number | null = null;
  /** A hold was announced; cleared when it ends, so the next hold is announced again. */
  let holding = false;
  /** A handoff failed at the hard threshold: pi compacts once the run settles. */
  let fallback = false;

  const thresholds = () => {
    const hard = Math.min(positiveNumber(pi.getFlag("compact-at"), DEFAULT_HARD), MAX_HARD);
    const soft = Math.min(positiveNumber(pi.getFlag("compact-soft-at"), DEFAULT_SOFT), hard - 1);
    return { soft, hard };
  };

  /** The last reply's cache state, or null when it has no usage to judge by. */
  const lastCache = (ctx: ExtensionContext) => {
    const message = branchMessages(ctx).findLast((m: any) => m?.role === "assistant");
    return cacheWarmth(message, {
      minRatio:
        Math.min(positiveNumber(pi.getFlag("compact-cache-at"), DEFAULT_CACHE_AT), 100) / 100,
      maxAgeMs: positiveNumber(pi.getFlag("compact-cache-for"), DEFAULT_CACHE_FOR_MIN) * 60_000,
    });
  };

  const branchMessages = (ctx: ExtensionContext) =>
    (ctx.sessionManager?.getBranch?.() ?? []).flatMap((entry) => {
      if (!entry || typeof entry !== "object" || !("type" in entry) || !("message" in entry))
        return [];
      return entry.type === "message" ? [entry.message] : [];
    });

  /**
   * Snapshot the branch that is about to be replaced, and return the record the
   * handoff names. Written under the agent dir rather than the working
   * directory: a transcript dumped into a project is one `git add -A` from
   * being committed, and pi's own session log is the only other copy.
   */
  const snapshot = (ctx: ExtensionContext, fallbackEntries?: unknown[]): Snapshot | null => {
    try {
      const dir = snapshotDir(process.env, ctx);
      const branch = ctx.sessionManager?.getBranch?.();
      const source = Array.isArray(branch) && branch.length > 0 ? branch : (fallbackEntries ?? []);
      if (source.length === 0) return null;
      const lines = source.map((entry) => JSON.stringify(entry));
      const file = join(dir, `${Date.now()}.jsonl`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, `${lines.join("\n")}\n`);
      pruneSnapshots(dir, file);
      return { file, restore: { path: displayPath(file), entries: lines.length } };
    } catch {
      // A failed snapshot must not block compaction: the handoff then has no
      // way back, and pi's own history still exists.
      return null;
    }
  };

  /**
   * A snapshot only exists for a handoff that points at it. A rejected handoff,
   * or one pi's own compaction replaces, would otherwise leave a transcript
   * dump nobody references.
   */
  const discardSnapshot = (snap: Snapshot | null) => {
    if (!snap) return;
    try {
      rmSync(snap.file, { force: true });
    } catch {
      // Best effort: an orphaned snapshot is untidy, never harmful.
    }
  };

  // pi resolves this per model; mirror the ordinary setting plus its override.
  const keepRecentFor = (ctx: ExtensionContext) => {
    try {
      const compaction = pi.getSettings?.()?.compaction;
      const key = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const override = key ? compaction?.modelOverrides?.[key]?.keepRecentTokens : undefined;
      const value = override ?? compaction?.keepRecentTokens ?? DEFAULT_KEEP_RECENT;
      return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : DEFAULT_KEEP_RECENT;
    } catch {
      return DEFAULT_KEEP_RECENT;
    }
  };

  const start = (ctx: ExtensionContext) => {
    if (compacting || !ctx.compact) return;
    compacting = true;
    requested = false;
    ctx.ui?.notify?.("safe-compact: compacting", "info");
    ctx.compact({
      onComplete: () => {
        compacting = false;
      },
      onError: (error: Error) => {
        compacting = false;
        ctx.ui?.notify?.(`safe-compact: compaction failed: ${error.message}`, "error");
      },
    });
  };

  pi.registerTool({
    name: "self_compact",
    label: "self_compact",
    annotations: LOCAL_DESTRUCTIVE,
    description:
      "Compact your own context at the next turn boundary. The turn is not interrupted: the run continues " +
      "with the verified handoff. Pass a note to your future self: it is carried through compaction verbatim.",
    promptSnippet: "self_compact(note?): compact context now, carrying your note verbatim",
    promptGuidelines: [
      "Call self_compact at a natural boundary (a subtask finished) once view_context shows the window filling. Put in the note what you would otherwise forget: the next step and anything unrecorded.",
    ],
    parameters: Type.Object({
      note: Type.Optional(Type.String({ description: "Handoff note to your future self." })),
    }),
    async execute(_id, params) {
      pendingNote = params?.note?.trim() || undefined;
      requested = true;
      return {
        content: [
          {
            type: "text",
            text: "Context compaction will run at the next turn boundary; the turn is not interrupted.",
          },
        ],
      };
    },
  });

  // Sizes only, never the text, and the event is left exactly as it came.
  let promptSections: Array<{ name: string; tokens: number }> | null = null;
  pi.on("before_agent_start", async (event) => {
    promptSections = sectionSizes(event?.systemPromptOptions?.sections);
  });

  const describeCurrentPrompt = () =>
    describePrompt({
      sections: promptSections,
      tools: pi.getAllTools?.(),
      active: pi.getActiveTools?.(),
    });

  pi.registerTool({
    name: "view_context",
    label: "view_context",
    annotations: LOCAL_READ,
    description:
      "Show context window usage, the safe-compact thresholds, and an estimate of where the prompt's tokens go (per-section sizes and tool declarations).",
    promptSnippet:
      "view_context(): context usage, compaction thresholds and estimated prompt section sizes",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const usage = ctx.getContextUsage?.();
      const info = { ...usage, ...thresholds(), compacting, prompt: describeCurrentPrompt() };
      return { content: [{ type: "text", text: JSON.stringify(info) }] };
    },
  });

  pi.on("turn_end", async (event, ctx) => {
    if (compacting) return;
    const { soft, hard } = thresholds();
    const usage = ctx.getContextUsage?.();
    const tokens = usage?.tokens ?? 0;
    const percent = usedPercent(usage);
    if (!requested) {
      if (percent === null || percent === undefined || percent < soft) return;
      if (rejectedAt !== null && tokens < rejectedAt + RETRY_GROWTH) return;

      if (percent < hard) {
        const cache = lastCache(ctx);
        if (cache && decideTrigger({ percent, soft, hard, warm: cache.warm }) === "hold") {
          if (!holding) {
            holding = true;
            const read = Math.round(cache.ratio * 100);
            ctx.ui?.notify?.(
              `safe-compact: holding off compacting, cache ${read}% read ${minutesAgo(cache.ageMs)}`,
              "info",
            );
          }
          return;
        }
        holding = false;
        if (waitedAt !== null && tokens < waitedAt + RETRY_GROWTH) return;
        const messages = branchMessages(ctx);
        const lastUser = messages.findLastIndex((m: any) => m?.role === "user");
        const asText = (list: unknown[]) => list.map((m) => messageText(m)).join("\n\n");
        const recentText = asText(messages.slice(-RECENT_ENTRIES));
        const currentRequest = lastUser >= 0 ? messageText(messages[lastUser]) : "";
        const previousWork = asText(
          messages.slice(Math.max(0, lastUser - RECENT_ENTRIES), Math.max(0, lastUser)),
        );
        let moment;
        try {
          moment = await judgeMoment({
            recentText,
            currentRequest,
            previousWork,
            ask,
            signal: anySignal([AbortSignal.timeout(MOMENT_TIMEOUT_MS), ctx.signal]),
          });
        } catch {
          waitedAt = tokens;
          return; // Jev unavailable: wait for the hard threshold
        }
        if (decideTrigger({ percent, soft, hard, moment }) !== "compact") {
          waitedAt = tokens;
          return;
        }
      }
    }
    requested = false;

    const entries = event?.context?.contextEntries;
    if (!Array.isArray(entries) || entries.length === 0) return;
    const deadlineAt = Date.now() + ENRICH_DEADLINE_MS;

    const keepRecentTokens = keepRecentFor(ctx);
    const rejected = (reason: string) => {
      rejectedAt = tokens;
      fallback ||= (percent ?? 0) >= hard;
      const next = fallback ? "pi compacts when this run settles" : "keeping context";
      ctx.ui?.notify?.(`safe-compact: ${reason}, ${next}`, "warning");
    };
    // Written before the handoff that names it, and thrown away again if what
    // ships is not that handoff.
    const snap = snapshot(ctx, entries);
    let draft;
    let rejection: string | undefined;
    try {
      draft = await buildBoundaryCompaction({
        entries,
        keepRecentTokens,
        note: pendingNote,
        restore: snap?.restore,
        taskStateHint: formatTaskStateHint(getTaskState()),
        deadlineAt,
        ask,
        signal: anySignal([ctx.signal, AbortSignal.timeout(HANDOFF_TIMEOUT_MS)]),
        onRejected: (reason: string) => {
          rejection = reason;
        },
      });
    } catch (error) {
      discardSnapshot(snap);
      rejected(error instanceof Error ? error.message : String(error));
      return;
    }
    if (!draft) {
      discardSnapshot(snap);
      // Nothing worth summarizing yet is the normal steady state; only warn
      // when a handoff was actually planned and then rejected.
      if (planBoundary({ entries, keepRecentTokens })) {
        rejected(rejection ?? "could not verify a smaller handoff");
      }
      return;
    }
    rejectedAt = null;
    waitedAt = null;
    holding = false;
    pendingNote = undefined;
    ctx.ui?.notify?.("safe-compact: compacted at the turn boundary", "info");
    const drafts = event?.entries ?? [];
    return { entries: [...drafts, compactionUsage({ type: "compaction", ...draft })] };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const { preparation, branchEntries, signal } = event;
    const snap = snapshot(ctx, Array.isArray(branchEntries) ? branchEntries : undefined);

    const fileOps = preparation.fileOps;
    const previousDetails = (Array.isArray(branchEntries) ? branchEntries : [])
      .toReversed()
      .find(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          "type" in entry &&
          entry.type === "compaction" &&
          "details" in entry &&
          entry.details,
      )?.details;
    const fileLists = mergeFileLists(fileListsFromDetails(previousDetails), {
      readFiles: [...(fileOps?.read ?? [])].filter(
        (file: string) => !fileOps?.written?.has(file) && !fileOps?.edited?.has(file),
      ),
      modifiedFiles: [...new Set([...(fileOps?.edited ?? []), ...(fileOps?.written ?? [])])],
    });
    try {
      const result = await composeHandoff({
        messages: [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
        previousSummary: preparation.previousSummary,
        fileLists,
        note: pendingNote,
        restore: snap?.restore,
        taskStateHint: formatTaskStateHint(getTaskState()),
        tokensBefore: preparation.tokensBefore,
        deadlineAt: Date.now() + ENRICH_DEADLINE_MS,
        ask,
        signal: anySignal([signal, AbortSignal.timeout(HANDOFF_TIMEOUT_MS)]),
      });
      if (!result) {
        discardSnapshot(snap);
        ctx.ui?.notify?.(
          "safe-compact: could not verify a handoff, using native compaction",
          "warning",
        );
        return;
      }
      noteConsumed = true;
      return {
        compaction: compactionUsage({
          summary: result.summary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          details: {
            ...result.details,
            readFiles: fileLists.readFiles,
            modifiedFiles: fileLists.modifiedFiles,
          },
        }),
      };
    } catch (error) {
      discardSnapshot(snap);
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui?.notify?.(`safe-compact: ${message}, using native compaction`, "warning");
    }
  });

  // The fallback waits for the run to settle: ctx.compact() mid-run would
  // abort it. Pi's compaction then asks this extension for a handoff once more
  // and, if that fails too, writes its own summary.
  pi.on("agent_settled", async (event, ctx) => {
    if (!fallback || event?.aborted) return;
    fallback = false;
    start(ctx);
  });

  pi.on("session_compact", () => {
    // Native fallback ran: the note never reached a summary, so deliver it as
    // its own message rather than lose it.
    if (pendingNote && !noteConsumed) {
      pi.sendMessage(
        { customType: "safe-compact-note", content: `Note to self: ${pendingNote}`, display: true },
        { deliverAs: "nextTurn" },
      );
    }
    pendingNote = undefined;
    noteConsumed = false;
    compacting = false;
    rejectedAt = null;
    waitedAt = null;
    holding = false;
    fallback = false;
  });

  pi.registerCommand("safe-compact", {
    description:
      "Compact now with the verified handoff. Optional argument: a note carried verbatim.",
    handler: async (args, ctx) => {
      pendingNote = args.trim() || undefined;
      start(ctx);
    },
  });

  pi.registerCommand("safe-compact-plan", {
    description: "Dry run: show the handoff that would replace this session's history",
    handler: async (args, ctx) => {
      const entries = projectBranchEntries(ctx.sessionManager?.getBranch?.() ?? []);
      const plan = planBoundary({ entries, keepRecentTokens: keepRecentFor(ctx) });
      if (!plan) {
        ctx.ui?.notify?.("safe-compact plan: nothing worth compacting yet", "info");
        return;
      }
      const note = args.trim() || undefined;
      ctx.ui?.setStatus?.("safe-compact-plan", "safe-compact: building plan...");
      ctx.ui?.notify?.("safe-compact: building dry-run plan...", "info");
      let result;
      try {
        result = await composeHandoff({
          messages: plan.messages,
          previousSummary: plan.previousSummary,
          fileLists: plan.fileLists,
          note,
          taskStateHint: formatTaskStateHint(getTaskState()),
          tokensBefore: plan.summarizedTokens + estimateTokens(plan.previousSummary ?? ""),
          deadlineAt: Date.now() + ENRICH_DEADLINE_MS,
          ask,
          signal: anySignal([ctx.signal, AbortSignal.timeout(HANDOFF_TIMEOUT_MS)]),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui?.notify?.(`safe-compact plan failed: ${message}`, "error");
        return;
      } finally {
        ctx.ui?.setStatus?.("safe-compact-plan", undefined);
      }
      if (!result) {
        ctx.ui?.notify?.(
          "safe-compact plan: no verified handoff, native compaction would run",
          "warning",
        );
        return;
      }
      await ctx.ui?.editor?.("safe-compact plan (dry run)", result.summary);
      if (
        ctx.compact &&
        typeof ctx.ui?.confirm === "function" &&
        (await ctx.ui.confirm("Apply compaction?", "Compact the session now using safe-compact?"))
      ) {
        pendingNote = note;
        start(ctx);
      }
    },
  });

  pi.registerCommand("safe-compact-info", {
    description: "Show safe-compact thresholds and current context usage",
    handler: async (_args, ctx) => {
      const { soft, hard } = thresholds();
      const percent = usedPercent(ctx.getContextUsage?.());
      const cache = lastCache(ctx);
      const cacheText = !cache
        ? "cache unknown"
        : `cache ${cache.warm ? "warm" : "cold"} (${Math.round(cache.ratio * 100)}% read, ${minutesAgo(cache.ageMs)})`;
      ctx.ui?.notify?.(
        `safe-compact: ${percent === null || percent === undefined ? "?" : Math.round(percent)}% used, soft ${soft}%, compact at ${hard}%, ${cacheText}, ${promptLine(describeCurrentPrompt())}`,
        "info",
      );
    },
  });
}
