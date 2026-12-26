// index.ts — pi extension: audit findings as a checklist that outlives the chat.
//
// Registers:
//   audit_findings — save findings and record what happened to each
//   /findings      — show what is open; `/findings clear` sets the list aside
//
// A prompt about an audit tells the agent to use the tool. At `agent_before_settle`,
// an agent working through the list is sent back while findings are open; a run that
// only reported them is not. The open ones are then shown to the user.

import { Type } from "typebox";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { isLoopActive, isReadOnlyMode } from "../../shared/mode-flags.mjs";
import { LOCAL_DESTRUCTIVE } from "../../shared/tool-annotations.mjs";
import {
  CLOSED,
  archiveFindings,
  createReminder,
  describeAll,
  describeOpen,
  findingsSection,
  observeEdits,
  observeRecord,
  openFindings,
  readFindings,
  recordFindings,
  takeReminder,
} from "./checklist.mjs";

const ENTRY = "audit-findings";

const cwdOf = (ctx?: ExtensionContext) => ctx?.cwd ?? process.cwd();

export default function piFindingsExtension(pi: ExtensionAPI) {
  // A child reports to its parent, which keeps the list.
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  // Whether this session has used the list. Another session's list is only mentioned.
  let active = false;
  // Whether this prompt worked on the findings, so the user is shown what is left.
  let worked = false;
  let reminder = createReminder();

  const showStatus = (ctx: ExtensionContext) => {
    const open = active ? openFindings(readFindings(cwdOf(ctx))).length : 0;
    ctx.ui?.setStatus?.(ENTRY, open ? `findings: ${open} open` : undefined);
  };

  pi.on("session_start", (_event, ctx) => {
    const branch: any[] = ctx?.sessionManager?.getBranch?.() ?? [];
    active = branch.some((entry) => entry?.customType === ENTRY);
    worked = false;
    reminder = createReminder();
    const open = openFindings(readFindings(cwdOf(ctx))).length;
    if (open && !active)
      ctx.ui?.notify?.(
        `${open} audit finding(s) still open from an earlier session. /findings lists them; /findings clear sets them aside.`,
        "info",
      );
    showStatus(ctx);
  });

  pi.on("input", () => {
    worked = false;
    reminder = { ...createReminder(), saidUntracked: reminder.saidUntracked };
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (event?.messageType !== "user" || isReadOnlyMode()) return;
    const section = findingsSection({
      prompt: event.prompt,
      items: readFindings(cwdOf(ctx)),
      active,
    });
    if (section) event.systemPromptOptions.sections.findings = section;
  });

  pi.on("tool_result", (event) => {
    if (!["edit", "write"].includes(event?.toolName) || event.isError) return;
    observeEdits(reminder, [event.input?.path ?? event.input?.file_path]);
  });
  pi.events?.on?.("subagents:workspace_changed", (payload) => {
    if (payload && typeof payload === "object" && "files" in payload)
      observeEdits(reminder, Array.isArray(payload.files) ? payload.files : []);
  });

  pi.registerTool({
    name: "audit_findings",
    label: "Audit findings",
    exposure: "deferred",
    // Writes a file in the workspace.
    annotations: LOCAL_DESTRUCTIVE,
    description:
      "Keep an audit's findings in a checklist (.pi/runs/findings.md) that survives restarts and compaction. " +
      "`add` saves new findings, one line each: the problem and where it is. `update` records what happened to " +
      "one: fixed (note what shows it), skipped (note the user's decision; never skip one yourself), or rejected " +
      "(note what shows it is not a real problem). Call it with neither to read the list.",
    parameters: Type.Object({
      add: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 300 }), {
          description: "New findings, most important first",
        }),
      ),
      update: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.Integer({ minimum: 1, description: "The finding's number in the list" }),
            status: Type.Union(["open", ...CLOSED].map((status: string) => Type.Literal(status))),
            note: Type.Optional(
              Type.String({ maxLength: 300, description: "Evidence; required unless reopening" }),
            ),
          }),
        ),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const { add = [], update = [] } = params;
      const cwd = cwdOf(ctx);
      const result = recordFindings(cwd, { add, update }, { continuing: active });
      if (!active && result.items.length > 0) {
        active = true;
        pi.appendEntry(ENTRY, {});
      }
      if (add.length || update.length) {
        worked = true;
        observeRecord(reminder, result);
      }
      showStatus(ctx);
      return {
        content: [{ type: "text", text: describeAll(result.items) }],
        details: { open: openFindings(result.items).length, total: result.items.length },
      };
    },
  });

  pi.on("agent_before_settle", (event, ctx) => {
    const done = event?.outcome === undefined || event.outcome === "completed";
    if (!active || !done || isLoopActive() || isReadOnlyMode()) return;
    const items = readFindings(cwdOf(ctx));
    showStatus(ctx);
    const content = takeReminder(reminder, items);
    if (content) {
      worked = true;
      return {
        entries: [
          ...(event?.entries ?? []),
          { type: "custom_message", customType: ENTRY, content, display: false },
        ],
        continue: true,
      };
    }
    if (worked && !event?.continue) ctx.ui?.notify?.(describeOpen(items), "info");
    return;
  });

  pi.registerCommand("findings", {
    description: "Show the open audit findings; /findings clear sets the list aside",
    handler: async (args, ctx) => {
      const cwd = cwdOf(ctx);
      if (args.trim() !== "clear") {
        ctx.ui?.notify?.(describeOpen(readFindings(cwd)), "info");
        return;
      }
      const name = archiveFindings(cwd);
      showStatus(ctx);
      ctx.ui?.notify?.(
        name ? `Set aside as .pi/runs/${name}.` : "No audit findings are saved here.",
        "info",
      );
    },
  });
}
