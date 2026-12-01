// plan-mode.ts — read-only /plan collaboration mode for pi.
//
// Lazy edition of @narumirw/pi-plan-mode: no menus, exports, fresh-session
// handoff, retention policies, or settings file. The workflow:
//
//   /plan <prompt>       -> enter plan mode and submit <prompt>
//   /plan approve        -> approve the plan: leaves plan mode and kicks off
//                           implementation from the plan file
//   /plan check          -> optional fresh-context comprehension check (appended)
//   /plan status         -> show state and the current plan file path
//   /plan edit           -> edit the plan in the editor dialog (Ctrl+G hands
//                           off to $EDITOR, then the plan is written back)
//   /plan exit | off     -> cancel plan mode without implementing
//   ctrl+alt+p           -> toggle plan mode
//   ctrl+alt+e           -> edit the plan (same as /plan edit)
//   --plan               -> start pi already in plan mode
//
// While active, the model explores read-only and finishes with
// plan_mode_complete({ plan }). The plan is written to .pi/PLAN.md in the
// current working directory (not repo-root PLAN.md — that collides with
// projects' own PLAN.md files and would force a per-project gitignore entry)
// — you read/edit it, then /plan approve ends plan mode and starts
// implementation from that file. The file is the durable artifact: it
// survives compaction and is the implementation handoff, so plan mode never
// needs in-memory retention. A footer status and a widget show the state.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { blockedBashCommand } from "../../shared/bash-policy.mjs";
import { createDialogQueue } from "../../shared/dialog-queue.mjs";
import { flagOff } from "../../shared/env-flag.mjs";
import { messageText } from "../../shared/message-text.mjs";
import { bindSystemOne } from "../../shared/systemone-session.mjs";
import { resolveApiKey } from "../../shared/systemone-config.mjs";
import { decideGate, judgeQuestion } from "./ask-gate.mjs";
import { PLAN_MODE_PROMPT } from "./plan-prompt.mjs";
import { createScoutSlots, runPlanScout } from "./plan-scout.mjs";
import { planProblem } from "./plan-shape.mjs";
import {
  QUESTION_DESCRIPTION,
  QUESTION_LABEL,
  approvalQuestionProblem,
  promptSection,
} from "./question.mjs";
import { runPlanComprehensionCheck, resolvePlanCheckModel } from "./plan-check.mjs";
import { reviewPlan } from "./plan-review.mjs";
import { fetchSmart } from "../web-fetch/fetch.mjs";
import { formatWebFetchResult, isKnownFormat } from "../web-fetch/format.mjs";
import { atomicWriteFile, preparePlanWrite } from "./plan-file.mjs";
import { LOCAL_READ, OPEN_DESTRUCTIVE, OPEN_READ } from "../../shared/tool-annotations.mjs";
import { planToolVerdict, selectPlanTools } from "./tool-policy.mjs";
import { setReadOnlyMode } from "../../shared/mode-flags.mjs";
import { setTaskState } from "../../shared/task-state.mjs";

const QUESTION_TOOL = "plan_mode_question";
const GATE_ENV = "PI_PLAN_JUDGE";

/** Catch clauses are `unknown`; only an Error is guaranteed a message. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Off means off, and no key means no request rather than a lost question. */
function gateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (flagOff(env?.[GATE_ENV])) {
    return false;
  }
  try {
    return Boolean(resolveApiKey(env));
  } catch {
    return false;
  }
}
const COMPLETE_TOOL = "plan_mode_complete";
const FETCH_TOOL = "plan_fetch_url";
const SCOUT_TOOL = "plan_scout";
// Tool membership is decided in tool-policy.mjs from annotations. lore_recall
// is not registered here; it stays allowed only as an unannotated external
// reader. web_search is the sanctioned open-world search path.
const DEFAULT_TOOLS = ["read", "bash", "edit", "write"];
// .pi/ rather than repo root: a root PLAN.md collides with projects' own
// PLAN.md files and would force a per-project gitignore entry.
const PLAN_DIR = ".pi";
const PLAN_FILENAME = "PLAN.md";
const MAX_PLAN_CHARS = 50000;

// Minimal structural context used by helpers; real ExtensionContext/command
// contexts satisfy it.
interface UiCtx {
  hasUI?: boolean;
  cwd?: string;
  ui?: {
    notify?: (title: string, level?: string) => void;
    setStatus?: (id: string, text: string | undefined) => void;
    setWidget?: (id: string, lines: string[] | undefined) => void;
    editor?: (title: string, prefill?: string) => Promise<string | undefined>;
    theme?: { fg?: (color: string, text: string) => string };
  };
}

interface PlanModeState {
  enabled: boolean;
  /** The user's own words: the evidence that a question is already answered. */
  lastUserMessage: string;
  previousTools: string[] | null;
  planPath: string | null;
  lastApprovedPlanPath: string | null;
}

export default function planMode(pi: ExtensionAPI) {
  bindSystemOne(pi, "plan-mode");
  const state: PlanModeState = {
    enabled: false,
    previousTools: null,
    planPath: null,
    lastApprovedPlanPath: null,
    lastUserMessage: "",
  };
  // Content we last wrote to planPath, so revisions can overwrite in place
  // while user edits are never clobbered.
  let lastWritten: string | null = null;
  // pi runs sibling tool calls concurrently, and the TUI dialog manager only
  // owns one dialog at a time. Serialize every interactive dialog (question
  // selects, the plan editor) so concurrent calls never open stacked dialogs
  // that hide each other and hang the tool batch.
  const enqueueDialog = createDialogQueue();

  function syncTaskState() {
    const planPath = state.planPath ?? state.lastApprovedPlanPath;
    const planApproved = !state.planPath && Boolean(state.lastApprovedPlanPath);
    setTaskState({
      planPath,
      planApproved,
      planMode: state.enabled,
    });
  }

  function notify(ctx: UiCtx, message: string) {
    if (ctx.hasUI) ctx.ui?.notify?.(message, "info");
  }

  /** The plan file when one exists on disk; otherwise notify (`noPlan` when none was written) and null. */
  function currentPlanFile(ctx: UiCtx, noPlan: string, allowApproved = false): string | null {
    const candidate = allowApproved
      ? (state.planPath ?? state.lastApprovedPlanPath)
      : state.planPath;
    if (!candidate) {
      notify(ctx, noPlan);
      return null;
    }
    if (!existsSync(candidate)) {
      notify(ctx, `Plan file missing (${candidate}) — re-plan or restore it first.`);
      return null;
    }
    return candidate;
  }

  function updateStatus(ctx: UiCtx) {
    if (!ctx.hasUI || !ctx.ui) return;
    if (state.enabled) {
      const label =
        ctx.ui.theme?.fg != null
          ? ctx.ui.theme.fg("warning", "plan (read-only)")
          : "plan (read-only)";
      ctx.ui.setStatus?.("plan-mode", label);
      ctx.ui.setWidget?.("plan-mode", [
        "Plan mode: active — read-only",
        state.planPath
          ? `Plan file: ${state.planPath} — /plan approve to implement`
          : "No plan yet — /plan <prompt> to start",
      ]);
    } else {
      ctx.ui.setStatus?.("plan-mode", undefined);
      ctx.ui.setWidget?.("plan-mode", undefined);
    }
  }

  function registeredTools() {
    try {
      const tools = pi.getAllTools();
      return Array.isArray(tools) ? tools : null;
    } catch {
      return null;
    }
  }

  function activatePlanTools() {
    pi.setActiveTools(selectPlanTools(registeredTools()));
  }

  function enterPlanMode(ctx: UiCtx) {
    if (state.enabled) return;
    try {
      state.previousTools = pi.getActiveTools();
    } catch {
      state.previousTools = null;
    }
    state.enabled = true;
    activatePlanTools();
    setReadOnlyMode(true);
    syncTaskState();
    updateStatus(ctx);
    notify(ctx, "Plan mode active — read-only. /plan exit to leave.");
  }

  function exitPlanMode(ctx: UiCtx, message?: string) {
    if (!state.enabled) return;
    state.enabled = false;
    pi.setActiveTools(state.previousTools ?? DEFAULT_TOOLS);
    state.previousTools = null;
    setReadOnlyMode(false);
    syncTaskState();
    updateStatus(ctx);
    notify(
      ctx,
      message ??
        (state.planPath
          ? `Plan mode off — tools restored. Plan file: ${state.planPath}.`
          : "Plan mode off — tools restored."),
    );
  }

  async function writePlanFile(ctx: UiCtx, plan: string): Promise<string> {
    const dir = ctx.cwd ?? process.cwd();
    const base = path.join(dir, PLAN_DIR, PLAN_FILENAME);
    // Read from the file we currently own (base or a previously allocated
    // alternate) so a revision after landing on .2 compares against .2, not
    // the stale base — otherwise every later revision would mismatch and
    // allocate a fresh alternate forever. See plan-file.mjs's resolvePlanFile
    // doc comment for the full decision table.
    const owned = state.planPath;
    let existing: string | null = null;
    try {
      existing = await readFile(owned ?? base, "utf8");
    } catch {
      existing = null;
    }
    const { path: chosen, content } = preparePlanWrite({
      base,
      plan,
      existing,
      lastWritten,
      owned,
      altTaken: (n) => existsSync(`${base}.${n}`),
    });
    await atomicWriteFile(chosen, content);
    state.planPath = chosen;
    state.lastApprovedPlanPath = null;
    lastWritten = content;
    syncTaskState();
    return chosen;
  }

  async function editPlanFile(ctx: UiCtx) {
    const planPath = currentPlanFile(
      ctx,
      "No plan file to edit yet — finish planning first.",
      true,
    );
    if (!planPath) return;
    if (!ctx.hasUI || !ctx.ui?.editor) {
      notify(ctx, "No interactive editor available in this mode — edit the plan file directly.");
      return;
    }
    // Queue with question dialogs so only one interactive dialog is open at a
    // time; read the file only when our turn comes so external edits made
    // while a question dialog was up are not clobbered.
    const editor = ctx.ui.editor;
    const outcome = await enqueueDialog(async () => {
      let current: string;
      try {
        current = await readFile(planPath, "utf8");
      } catch (error) {
        notify(ctx, `Failed to read ${planPath}: ${errorMessage(error)}`);
        return null;
      }
      const edited = await editor("Edit plan — Ctrl+G opens $EDITOR:", current);
      if (edited === undefined || edited === null) {
        notify(ctx, "Edit cancelled — plan unchanged.");
        return null;
      }
      return { edited, current };
    });
    if (outcome === null) return;
    const { edited, current } = outcome;
    if (edited === current) {
      notify(ctx, "No changes — plan unchanged.");
      return;
    }
    try {
      await atomicWriteFile(planPath, edited);
    } catch (error) {
      notify(ctx, `Failed to write ${planPath}: ${errorMessage(error)}`);
      return;
    }
    if (state.planPath === planPath) {
      lastWritten = edited;
    }
    updateStatus(ctx);
    notify(ctx, `Plan updated — ${planPath}.`);
  }

  // --- Command -------------------------------------------------------------

  pi.registerCommand("plan", {
    description: "Plan mode: <prompt> | approve | check | status | edit | exit",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim();
      if (arg === "status" || arg === "") {
        let planLine = "";
        let idlePlan = "";
        if (state.planPath) {
          planLine = `\nPlan file: ${state.planPath}`;
          idlePlan = `\nPlan file: ${state.planPath} (edit it, then /plan approve to implement)`;
        } else if (state.lastApprovedPlanPath) {
          planLine = `\nApproved plan: ${state.lastApprovedPlanPath}`;
          idlePlan = `\nApproved plan: ${state.lastApprovedPlanPath} (implementing — /plan edit to update)`;
        }
        const names = selectPlanTools(registeredTools()).join(", ");
        const active = `Plan mode: active — read-only (tools: ${names}).${planLine}`;
        const usage = "\nusage: /plan <prompt> | approve | check | status | edit | exit";
        notify(ctx, state.enabled ? active : `Plan mode: off.${idlePlan}${usage}`);
        return;
      }
      if (arg === "start") {
        enterPlanMode(ctx);
        return;
      }
      if (arg === "check") {
        const checkPath = currentPlanFile(ctx, "No plan file yet — finish planning first.", true);
        if (!checkPath) return;
        let currentPlan: string;
        try {
          currentPlan = await readFile(checkPath, "utf8");
        } catch (error) {
          notify(ctx, `Failed to read ${checkPath}: ${errorMessage(error)}`);
          return;
        }
        notify(ctx, "Plan comprehension check running (one read-only child + TypeSafe)…");
        const routerFile = path.join(getAgentDir(), "router.json");
        const checked = await runPlanComprehensionCheck({
          planPath: checkPath,
          planText: currentPlan,
          cwd: ctx.cwd ?? process.cwd(),
          env: process.env,
          modelRegistry: ctx.modelRegistry,
          parentModel: ctx.model,
          ctx,
          routerFile,
          resolveModel: (registry, parent, commandCtx) =>
            resolvePlanCheckModel(registry, parent, commandCtx, routerFile),
        }).catch((error) => ({
          appendix: null,
          notify: `Plan check failed: ${errorMessage(error)}`,
        }));
        if (!checked.appendix) {
          notify(ctx, checked.notify ?? "Plan check produced nothing to append.");
          return;
        }
        try {
          const merged =
            currentPlan.trimEnd() +
            (currentPlan.endsWith("\n") ? "" : "\n") +
            "\n" +
            checked.appendix;
          await atomicWriteFile(checkPath, merged);
          if (state.planPath === checkPath) {
            lastWritten = merged;
          }
        } catch (error) {
          notify(ctx, `Failed to write ${checkPath}: ${errorMessage(error)}`);
          return;
        }
        notify(ctx, checked.notify ?? "Plan comprehension check appended.");
        return;
      }
      if (arg === "approve") {
        if (!state.planPath && state.lastApprovedPlanPath) {
          notify(ctx, `Plan already approved (${state.lastApprovedPlanPath}).`);
          return;
        }
        const planFile = currentPlanFile(
          ctx,
          "No plan to approve yet — finish planning first (the agent calls plan_mode_complete).",
        );
        if (!planFile) return;
        state.lastApprovedPlanPath = planFile;
        state.planPath = null;
        lastWritten = null;
        exitPlanMode(ctx, `Plan approved — leaving plan mode. Implementing from ${planFile}.`);
        syncTaskState();
        await pi.sendUserMessage(
          `The plan is approved. Read ${planFile} and implement it exactly as written.`,
          {
            deliverAs: "followUp",
          },
        );
        return;
      }
      if (arg === "edit") {
        await editPlanFile(ctx);
        return;
      }
      if (arg === "exit" || arg === "off") {
        exitPlanMode(ctx, "Plan mode cancelled — tools restored.");
        return;
      }
      // /plan <prompt>: enter plan mode and submit the prompt.
      enterPlanMode(ctx);
      await pi.sendUserMessage(arg, { deliverAs: "followUp" });
    },
  });

  // --- Flag, shortcuts, session start --------------------------------------

  pi.registerFlag("plan", {
    description: "Start in plan mode (read-only)",
    type: "boolean",
    default: false,
  });

  pi.registerShortcut("ctrl+alt+p", {
    description: "Toggle plan mode",
    handler: (ctx) => (state.enabled ? exitPlanMode(ctx) : enterPlanMode(ctx)),
  });

  pi.registerShortcut("ctrl+alt+e", {
    description: "Edit plan in external editor",
    handler: async (ctx) => {
      await editPlanFile(ctx);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    state.lastUserMessage = "";
    if (pi.getFlag("plan") && !state.enabled) enterPlanMode(ctx);
    syncTaskState();
  });

  // What the user asked for is the evidence a question is already answered, so
  // the last thing they said is kept. Only the last: an earlier turn's wording
  // would be answering a question nobody is asking any more.
  pi.on("message_end", (event) => {
    if (event?.message?.role !== "user") return;
    const text = messageText(event.message.content).trim();
    if (text) state.lastUserMessage = text;
  });

  // --- Prompt injection + tool enforcement ----------------------------------

  // Pi 1.2+: add a prompt section instead of returning `systemPrompt`, which
  // would replace the whole prompt (and every other extension's sections).
  // Applies to custom-message runs too: plan mode restricts every run.
  pi.on("before_agent_start", (event) => {
    if (state.enabled) activatePlanTools();
    // Outside plan mode the agent still gets a short note that it can ask.
    const [name, text] = promptSection(state.enabled, PLAN_MODE_PROMPT);
    event.systemPromptOptions.sections[name] = text;
  });

  // --- Tool-call blocking ----------------------------------------------------

  pi.on("tool_call", (event) => {
    if (!state.enabled) return;
    // readOnlyHint: true is trusted only for tools this repo registers.
    // Unannotated tools from other packages keep the previous external
    // allowlist. Writers stay blocked, except plan_mode_complete, which
    // only writes the plan file.
    const tools = registeredTools();
    const info = tools?.find((tool) => tool.name === event.toolName);
    const verdict = planToolVerdict(event.toolName, info, {
      registryUnavailable: tools === null,
    });
    if (verdict === "block") {
      return { block: true, reason: `Plan mode blocks ${event.toolName} — read-only planning.` };
    }
    if (verdict === "bash") {
      const command = typeof event.input?.command === "string" ? event.input.command : "";
      const blocked = blockedBashCommand(command);
      if (blocked) {
        return {
          block: true,
          reason: `Plan mode blocks bash command (read-only allowlist): ${blocked}`,
        };
      }
    }
  });

  // --- Tools ----------------------------------------------------------------

  pi.registerTool({
    name: QUESTION_TOOL,
    label: QUESTION_LABEL,
    exposure: "deferred",
    annotations: OPEN_READ,
    description: QUESTION_DESCRIPTION,
    parameters: Type.Object({
      title: Type.Optional(
        Type.String({ description: "Short title for the question (grill format)" }),
      ),
      question: Type.String({ description: "The question to ask" }),
      options: Type.Array(Type.String(), {
        description: "2-4 meaningful options; the user may also type their own",
      }),
      recommended: Type.Optional(
        Type.String({ description: "Your recommended answer, shown to the user" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const title = typeof params?.title === "string" ? params.title.trim() : "";
      const question = String(params?.question ?? "").trim();
      const options = Array.isArray(params?.options) ? params.options.map(String) : [];
      const recommended = typeof params?.recommended === "string" ? params.recommended.trim() : "";
      if (!question) {
        return { content: [{ type: "text", text: "Rejected: question is empty." }] };
      }
      if (options.length < 2 || options.length > 4) {
        return {
          content: [
            {
              type: "text",
              text: `Rejected: expected 2-4 options, got ${options.length}. Call plan_mode_question again with 2-4 meaningful options.`,
            },
          ],
        };
      }
      // While planning, approval has one route (plan_mode_complete). Outside plan
      // mode there is no plan to approve, so "should I proceed?" stays a fair question.
      const refused = state.enabled ? approvalQuestionProblem({ title, question, options }) : null;
      if (refused) {
        return { content: [{ type: "text", text: refused }] };
      }
      // A question the context already settles does not deserve a dialog. The
      // judgment is deliberately conservative and silent on doubt: a
      // preference, a cost, an interface, a deletion, thin confidence or no
      // recommendation to check against all ask the user exactly as before.
      if (gateEnabled()) {
        const judged = await judgeQuestion({
          question,
          options,
          recommended,
          request: state.lastUserMessage,
        });
        const decision = decideGate({ question, options, recommended }, judged);
        if (decision.answer) {
          notify(ctx, `Plan mode: answered from context — ${decision.reason}`);
          return {
            content: [
              {
                type: "text",
                text:
                  `User answered: ${decision.answer}\n\n` +
                  `(Not the user: the plan-mode judge inferred this from the context — ${decision.reason}. ` +
                  "State that in the plan, and ask the user directly if the reading is wrong.)",
              },
            ],
          };
        }
      }

      if (!ctx.hasUI || !ctx.ui?.select) {
        return {
          content: [
            {
              type: "text",
              text: "No interactive UI available. Ask the question in plain text and wait for the answer before finalizing.",
            },
          ],
        };
      }
      const select = ctx.ui.select;
      try {
        const dialogTitle = [
          title ? `❓ ${title}` : "",
          question,
          recommended ? `➡️ Recommended: ${recommended}` : "",
        ]
          .filter((part) => part.length > 0)
          .join("\n\n");
        // Sibling tool calls run concurrently, so questions fired in one round
        // must share the dialog queue — an unqueued select would be hidden
        // behind the next question's dialog and hang the batch.
        const choice = await enqueueDialog(() => select(dialogTitle, options));
        if (choice === undefined || choice === null) {
          return {
            content: [
              {
                type: "text",
                text: "Question cancelled by the user. Ask one concise plain-text question, or proceed only with a clearly stated low-risk assumption.",
              },
            ],
          };
        }
        return { content: [{ type: "text", text: `User answered: ${choice}` }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Question dialog failed (${errorMessage(error)}). Ask the question in plain text instead.`,
            },
          ],
        };
      }
    },
  });

  pi.registerTool({
    name: COMPLETE_TOOL,
    label: "Plan Mode Complete",
    exposure: "deferred",
    annotations: OPEN_DESTRUCTIVE,
    description:
      "Submit the complete, decision-final implementation plan as Markdown. Call this alone as your final action — " +
      "the plan is written to a file for the user to review and edit before implementation.",
    parameters: Type.Object({
      plan: Type.String({ description: "Complete implementation plan in Markdown" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!state.enabled) {
        return {
          content: [{ type: "text", text: "Not in plan mode — plan_mode_complete is inactive." }],
        };
      }
      const plan = String(params?.plan ?? "").trim();
      if (!plan) {
        return { content: [{ type: "text", text: "Rejected: plan is empty." }] };
      }
      if (plan.length > MAX_PLAN_CHARS) {
        return {
          content: [
            {
              type: "text",
              text: `Rejected: plan is ${plan.length} characters; the limit is ${MAX_PLAN_CHARS}. Shorten it and call plan_mode_complete again.`,
            },
          ],
        };
      }
      // A plan that names no check is refused, in code: the plan review below
      // can only point at a missing one, and needs a key to do even that.
      const shape = planProblem(plan);
      if (shape) {
        return { content: [{ type: "text", text: `Rejected: ${shape}` }] };
      }
      // The plan review AGENTS.md asks for, in code rather than in a promise to
      // remember: each step is asked whether it names its verification and
      // what else depends on it, and the answer is appended to the file the
      // user is about to read. It never blocks the plan.
      const review = await reviewPlan({ plan, env: process.env }).catch(() => ({ appendix: null }));
      const reviewed = review.appendix ? `${plan}\n\n${review.appendix}` : plan;

      let savedPath: string;
      try {
        savedPath = await writePlanFile(ctx, reviewed);
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to write the plan file: ${errorMessage(error)}. Report this and ask how to proceed.`,
            },
          ],
        };
      }
      updateStatus(ctx);
      notify(
        ctx,
        `Plan saved to ${savedPath} — review and edit it, then /plan approve to start implementation.`,
      );
      return {
        content: [
          {
            type: "text",
            text: `Plan accepted and written to ${savedPath}. The user will review or edit it and approve with /plan approve — stay in plan mode until then. Re-read the file if you need to revise it.`,
          },
        ],
        terminate: true,
      };
    },
  });

  // At most three at once: pi runs sibling tool calls concurrently, so a batch of
  // scouts is a batch of children.
  const scoutSlots = createScoutSlots();

  pi.registerTool({
    name: SCOUT_TOOL,
    label: "Plan Scout (read-only)",
    exposure: "deferred",
    annotations: LOCAL_READ,
    description:
      "Send a read-only scout into the repository and get its report back. The scout has fresh context and can only read, " +
      "search and outline files: no shell, no edits, no web. Call it up to 3 times in one batch, one per area to understand. " +
      "The brief must stand alone: the question, the paths or symbols to start from, what matters about this repo, and what to bring back.",
    parameters: Type.Object({
      task: Type.String({
        description:
          "The complete brief. The scout cannot see this conversation, so write the context into it.",
      }),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!state.enabled) {
        return {
          content: [{ type: "text", text: "Not in plan mode: plan_scout is inactive." }],
        };
      }
      if (!scoutSlots.take()) {
        return {
          content: [
            {
              type: "text",
              text: "Three scouts are already running. Read their reports, then send the next one.",
            },
          ],
        };
      }
      try {
        const out = await runPlanScout({
          task: params?.task,
          cwd: ctx.cwd ?? process.cwd(),
          model: ctx.model,
          signal,
        });
        // Not isError: pi would blindly retry the same failing call.
        return { content: [{ type: "text", text: out.text }] };
      } finally {
        scoutSlots.release();
      }
    },
  });

  pi.registerTool({
    name: FETCH_TOOL,
    label: "Fetch URL (read-only web access)",
    exposure: "deferred",
    annotations: OPEN_READ,
    description:
      "Fetch an http(s) URL and return readable content for planning research — " +
      "the sanctioned network path (curl/wget are blocked in plan mode). " +
      "Returns clean markdown with title/URL metadata by default; GitHub URLs use the gh CLI when available. " +
      "Does not execute JavaScript. Use it instead of bash for anything network-related.",
    parameters: Type.Object({
      url: Type.String({ description: "The http(s) URL to fetch" }),
      format: Type.Optional(
        Type.String({
          description: "Output format: markdown (default), html, text, json, or raw.",
        }),
      ),
      maxChars: Type.Optional(
        Type.Integer({ minimum: 1000, description: "Content cap in characters (default 40000)." }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, _ctx) {
      if (!state.enabled) {
        return {
          content: [{ type: "text", text: "Not in plan mode — plan_fetch_url is inactive." }],
        };
      }
      const url = String(params?.url ?? "").trim();
      if (!url) {
        return { content: [{ type: "text", text: "Rejected: url is empty." }] };
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return { content: [{ type: "text", text: `Rejected: "${url}" is not a valid URL.` }] };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          content: [
            {
              type: "text",
              text: `Rejected: only http(s) URLs are allowed, got ${parsed.protocol}//.`,
            },
          ],
        };
      }
      const format = typeof params?.format === "string" ? params.format : "markdown";
      if (!isKnownFormat(format)) {
        return {
          content: [
            {
              type: "text",
              text: `Rejected: format must be one of markdown, html, text, json, raw. Got "${format}".`,
            },
          ],
        };
      }
      const requestedMaxChars = Number(params?.maxChars);
      const maxChars = Number.isFinite(requestedMaxChars)
        ? Math.min(1_000_000, Math.max(1000, Math.trunc(requestedMaxChars)))
        : 40_000;

      // Same fetch engine as web_fetch (browser-like headers, redirects,
      // alternate-content fallback, gh for GitHub URLs), with plan mode's own
      // caps: 20s timeout, 40k default content cap, Esc-cancellable.
      onUpdate?.({ content: [{ type: "text", text: `Fetching ${url}…` }] });
      try {
        const outcome = await fetchSmart({ url, format, maxChars, timeoutMs: 20_000, signal });
        const text = formatWebFetchResult(outcome, { format, maxChars });
        if (!text.trim()) {
          return {
            content: [
              {
                type: "text",
                text: `Fetched ${outcome.finalUrl ?? url} — no readable content found.`,
              },
            ],
          };
        }
        return { content: [{ type: "text", text }] };
      } catch (error) {
        let reason;
        if (signal?.aborted) reason = "cancelled by the user";
        else if (error instanceof Error) reason = error.message;
        else reason = String(error);
        return {
          content: [
            {
              type: "text",
              text: `Fetch failed: ${reason}. Try a different URL or skip the web research.`,
            },
          ],
        };
      }
    },
  });
}
