// child-policy.mjs — inline child-session extension: bash allowlist / block writers.

import { blockedBashCommand } from "../../shared/bash-policy.mjs";

export function evaluateChildToolCall(event, { allowlistBash = false, blockWriters = false } = {}) {
  const name = event?.toolName;
  if (name === "subagent") {
    return { block: true, reason: "Subagents cannot spawn subagents." };
  }
  if (blockWriters && (name === "edit" || name === "write")) {
    return { block: true, reason: `Read-only subagent blocks ${name}.` };
  }
  if (allowlistBash && name === "bash") {
    const command = typeof event.input?.command === "string" ? event.input.command : "";
    const blocked = blockedBashCommand(command);
    if (blocked) {
      return { block: true, reason: `Read-only subagent blocks bash command: ${blocked}` };
    }
  }
  return undefined;
}

export function createChildPolicyExtension({ allowlistBash = false, blockWriters = false } = {}) {
  return {
    name: "subagent-child-policy",
    factory(pi) {
      pi.on("tool_call", async (event) =>
        evaluateChildToolCall(event, { allowlistBash, blockWriters }),
      );
    },
  };
}

// Extensions a child should not load: they inject persona, memory, interactive
// prompts, or parent-only mutation locks meant for the interactive session,
// which costs tokens, distracts a focused worker, or deadlocks a worker that
// lacks interactive tools (`plan_mode_question`, `diagnosis_checkpoint`). Tool
// extensions (code-search, web-fetch, typesafe, guardrail) stay. The router is
// loaded on purpose: a child inherits the `router/auto` model, so the extension
// that registers it must be there. Its route() sees PI_SUBAGENT_CHILD:
// inheriting children get the base model without judging; pinned or
// cross-family physical models are kept as-is.
const CHILD_EXCLUDED =
  /[\\/](?:extensions[\\/]lore(?:-v2)?|packages[\\/](?:prompt-coach|skill-select|plan-mode|diagnosis-nudge))[\\/]/;

export function keepChildExtension(extension) {
  const where = `${extension?.resolvedPath ?? extension?.path ?? ""}`;
  return !CHILD_EXCLUDED.test(where);
}
