// index.ts — pi extension: checkpoint.
//
// Auto-snapshots the working tree into a loose git tree object once per user
// input right before the first mutating tool call, and provides /checkpoint,
// /undo, and /diff-turn commands.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { shortSha } from "../../shared/revision.mjs";
import {
  createCheckpointStore,
  diffCheckpoint,
  formatCheckpointList,
  formatDiffSummary,
  formatUndoConfirmMessage,
  isMutatingToolCall,
  parseCheckpointArgs,
  parseDiffTurnArgs,
  parseUndoArgs,
  restoreCheckpoint,
  snapshotWorkingTree,
} from "./checkpoint.mjs";

function notify(ctx: ExtensionContext, text: string, level: string = "info") {
  ctx.ui?.notify?.(text, level);
}

export default function piCheckpointExtension(pi: ExtensionAPI) {
  const store = createCheckpointStore();
  let turnEpoch = 0;
  let turnSnapshotted = false;
  let pendingSnapshot: Promise<void> | null = null;

  const resetTurn = () => {
    turnEpoch++;
    turnSnapshotted = false;
    pendingSnapshot = null;
  };

  pi.on("session_start", () => {
    store.clear();
    resetTurn();
  });

  pi.on("input", () => {
    resetTurn();
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!isMutatingToolCall(event?.toolName, event?.input)) return;
    if (turnSnapshotted) return;
    if (pendingSnapshot) {
      await pendingSnapshot;
      return;
    }

    const epoch = turnEpoch;
    const cwd = ctx.cwd ?? process.cwd();
    const label = `auto: ${String(event?.toolName ?? "mutation")}`;

    const task = (async () => {
      try {
        const snap = await snapshotWorkingTree(cwd);
        if (epoch !== turnEpoch) return;
        if (snap) {
          store.push({ label, tree: snap.tree, cwd: snap.cwd });
        }
      } catch {
        // Never block a tool call if git snapshot fails.
      } finally {
        if (epoch === turnEpoch) {
          turnSnapshotted = true;
          pendingSnapshot = null;
        }
      }
    })();

    pendingSnapshot = task;
    await task;
  });

  pi.registerCommand("checkpoint", {
    description: "Save a working-tree checkpoint, list checkpoints, or clear them",
    handler: async (args, ctx) => {
      const parsed = parseCheckpointArgs(args);
      if (parsed.action === "list") {
        notify(ctx, formatCheckpointList(store.list()), "info");
        return;
      }
      if (parsed.action === "clear") {
        const removed = store.clear();
        notify(
          ctx,
          removed > 0 ? `Cleared ${removed} checkpoint(s).` : "No checkpoints to clear.",
          "info",
        );
        return;
      }

      const cwd = ctx.cwd ?? process.cwd();
      const snap = await snapshotWorkingTree(cwd);
      if (!snap) {
        notify(ctx, "Not inside a git repository (or no commits yet).", "warning");
        return;
      }
      const entry = store.push({ label: parsed.label, tree: snap.tree, cwd: snap.cwd });
      notify(
        ctx,
        `Saved checkpoint ${entry.id} (${shortSha(entry.tree, 7)}) — ${entry.label}`,
        "info",
      );
    },
  });

  pi.registerCommand("diff-turn", {
    description: "Show a concise diff summary since the latest (or specified) checkpoint",
    handler: async (args, ctx) => {
      const { id } = parseDiffTurnArgs(args);
      const cp = store.get(id);
      if (!cp) {
        notify(ctx, id ? `Checkpoint not found: ${id}` : "No checkpoints saved.", "warning");
        return;
      }
      const diff = await diffCheckpoint(cp.cwd, cp.tree);
      if (!diff) {
        notify(ctx, `Failed to diff checkpoint ${cp.id}.`, "error");
        return;
      }
      notify(ctx, formatDiffSummary(cp, diff), "info");
    },
  });

  pi.registerCommand("undo", {
    description: "Restore the working tree to the latest (or specified) checkpoint",
    handler: async (args, ctx) => {
      const { force, id } = parseUndoArgs(args);
      const cp = store.get(id);
      if (!cp) {
        notify(ctx, id ? `Checkpoint not found: ${id}` : "No checkpoints saved.", "warning");
        return;
      }
      const diff = await diffCheckpoint(cp.cwd, cp.tree);
      if (!diff) {
        notify(ctx, `Failed to inspect checkpoint ${cp.id}.`, "error");
        return;
      }
      if (!diff.changed) {
        notify(ctx, `Working tree already matches ${cp.id} (${cp.label}).`, "info");
        return;
      }

      if (!force) {
        if (!ctx.hasUI || !ctx.ui?.confirm) {
          notify(ctx, "Pass --force to restore without interactive confirmation.", "warning");
          return;
        }
        let confirmed = false;
        try {
          confirmed =
            (await ctx.ui.confirm(
              `Restore checkpoint ${cp.id}?`,
              formatUndoConfirmMessage(cp, diff),
            )) === true;
        } catch {
          confirmed = false;
        }
        if (!confirmed) {
          notify(ctx, "Undo cancelled.", "info");
          return;
        }
      }

      const result = await restoreCheckpoint(cp.cwd, cp.tree);
      if (!result.restored) {
        notify(ctx, `Failed to restore ${cp.id}: ${result.error}`, "error");
        return;
      }
      const count = result.files.length;
      notify(
        ctx,
        `Restored ${cp.id} (${cp.label}): ${count} ${count === 1 ? "file" : "files"} reverted.`,
        "info",
      );
    },
  });
}
